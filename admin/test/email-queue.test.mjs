// Pruebas de la etapa D2.2 sin Worker: el email de acceso después de confirmar un pago
// (sendAccessEmail y processEntry) y la fase de emails del Cron (runEmailQueue): creación de los envíos
// que faltan, reintentos, presupuesto compartido, hora límite, pausa y recuperaciones trabadas.
// SQLite en memoria con las migraciones reales, Resend simulado en 127.0.0.1 y secretos sintéticos.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createAccessSend, EMAIL_TIMEOUT_MS, sendAccessEmail } from '../../src/lib/email.ts';
import { runEmailQueue, SEND_CALLS } from '../../src/lib/email-queue.ts';
import { processEntry } from '../../src/lib/notifications.ts';
import { applyPayment } from '../../src/lib/payments.ts';
import { CALL_LIMIT } from '../../src/lib/reconcile.ts';
import { memoryD1 } from './d1-memory.mjs';
import { startResend } from './resend-mock.mjs';

const SECRET = randomBytes(32).toString('base64url');
const MP = { token: 'TEST-x', api: 'http://127.0.0.1:1', siteUrl: null, collectorId: '777' };
const MIN = 60_000;
let resend;
let store;
let clock;
let counter = 0;

before(async () => { resend = await startResend(); });
after(async () => { await resend.close(); });
beforeEach(() => {
  store = memoryD1();
  resend.reset();
  clock = Date.now();
});

const config = () => ({ apiKey: 're_prueba', api: resend.base, from: 'JFitness <tienda@example.com>', storeUrl: 'https://tienda.example', secret: SECRET, timeoutMs: EMAIL_TIMEOUT_MS });
const now = () => clock;
const iso = (time) => new Date(time).toISOString();
const count = (where = '1 = 1') => store.rows(`SELECT count(*) AS n FROM email_log WHERE ${where}`)[0].n;

function addOrder() {
  counter += 1;
  const id = counter.toString(16).padStart(32, 'c');
  store.db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES (?, 'comprador@example.com', 'pending', 1000, ?)").run(id, `h${id}`);
  store.db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES (?, ?, 'guia', 'Guía', 1000)").run(`i${id}`, id);
  return id;
}
const payment = (order, fields = {}) => {
  counter += 1;
  return {
    id: String(80000 + counter), status: 'approved', statusDetail: 'accredited', amountCents: 1000, refundedCents: 0, currency: 'ARS', collectorId: '777',
    externalReference: order, dateCreated: null, dateApproved: '2026-11-24T12:00:00.000Z', updatedAt: iso(Date.now() + counter * MIN), ...fields,
  };
};
async function paidOrder() {
  const order = addOrder();
  await applyPayment(store.d1, MP, payment(order), 'retorno');
  return order;
}
// Base contada: cada llamada a D1 (run, all, first, batch) suma una, como en el Cron
function counted() {
  const calls = { n: 0 };
  const wrap = (statement) => ({ ...statement, bind: (...args) => wrap(statement.bind(...args)), run: () => { calls.n += 1; return statement.run(); }, all: () => { calls.n += 1; return statement.all(); }, first: (c) => { calls.n += 1; return statement.first(c); } });
  return { calls, db: { prepare: (query) => wrap(store.d1.prepare(query)), batch: (statements) => { calls.n += 1; return store.d1.batch(statements); } } };
}

describe('Después de confirmar un pago', () => {
  test('sendAccessEmail: sin configuración no crea nada; con configuración crea y manda una sola vez; un error de la base no se propaga', async () => {
    const order = await paidOrder();
    assert.deepEqual(await sendAccessEmail(store.d1, null, order), { result: 'sin_configuracion' });
    assert.equal(count(), 0);
    assert.equal((await sendAccessEmail(store.d1, config(), order)).result, 'enviado');
    assert.deepEqual(await sendAccessEmail(store.d1, config(), order), { result: 'sin_envio' });
    assert.equal(resend.state.delivered.length, 1);
    assert.equal(count("status = 'enviado'"), 1);
    // La base falla al crear: se registra el motivo y no se lanza
    const other = await paidOrder();
    store.state.failNextBatch = new Error('D1 no disponible');
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      assert.deepEqual(await sendAccessEmail(store.d1, config(), other), { result: 'error' });
    } finally {
      console.error = original;
    }
    assert.deepEqual(errors, ['No se pudo enviar el email de acceso: D1 no disponible']);
  });

  test('processEntry: avisa el pedido solo cuando quedó pagado; un error de quien escucha no cambia la confirmación', async () => {
    const mpJson = (order, status) => ({ id: 0, status, status_detail: status === 'approved' ? 'accredited' : 'pending_contingency', transaction_amount: 10,
      transaction_amount_refunded: 0, currency_id: 'ARS', collector_id: 777, external_reference: order, date_approved: null, date_last_updated: iso(Date.now()) });
    const seen = [];
    const take = (id) => store.db.prepare("INSERT INTO payment_notifications (id, source, payment_id, type, lease_run) VALUES (?, 'aviso', ?, 'payment', 'r1')").run(id, id.slice(6));
    for (const [status, paid] of [['in_process', false], ['approved', true]]) {
      const order = addOrder();
      const fetchStub = async (url) => new Response(JSON.stringify({ ...mpJson(order, status), id: Number(url.split('/').at(-1)) }), { status: 200 });
      const entry = `aviso:${90000 + counter}`;
      take(entry);
      const result = await processEntry(store.d1, { ...MP, fetch: fetchStub }, { id: entry, paymentId: entry.slice(6), source: 'aviso' }, 'r1', Date.now(), (id) => seen.push(id));
      assert.deepEqual(result, { ok: true });
      assert.equal(seen.includes(order), paid, status);
    }
    // Quien escucha falla: la entrada queda procesada igual
    const order = addOrder();
    const entry = `aviso:${90000 + counter}`;
    take(entry);
    const original = console.error;
    console.error = () => {};
    try {
      const fetchStub = async () => new Response(JSON.stringify({ ...mpJson(order, 'approved'), id: Number(entry.slice(6)) }), { status: 200 });
      assert.deepEqual(await processEntry(store.d1, { ...MP, fetch: fetchStub }, { id: entry, paymentId: entry.slice(6), source: 'aviso' }, 'r1', Date.now(), () => { throw new Error('falla'); }), { ok: true });
    } finally {
      console.error = original;
    }
    assert.equal(store.rows('SELECT status FROM orders WHERE id = ?', order)[0].status, 'paid');
    assert.notEqual(store.rows('SELECT processed_at FROM payment_notifications WHERE id = ?', entry)[0].processed_at, null);
  });
});

describe('Fase de emails del Cron', () => {
  test('Crea y manda el email de los pedidos pagados que no lo tienen; no los anteriores a la fecha de corte', async () => {
    const fresh = [await paidOrder(), await paidOrder()];
    const old = await paidOrder();
    store.db.prepare("UPDATE orders SET paid_at = datetime((SELECT access_emails_since FROM email_settings), '-1 second') WHERE id = ?").run(old);
    const pending = addOrder();
    const { calls, db } = counted();
    const summary = await runEmailQueue(db, config(), { now });
    assert.equal(summary.created, 2);
    assert.equal(summary.sent, 2);
    assert.equal(summary.stopped, 'terminó');
    // 1 (batch inicial) + 2 creaciones + 1 (vencidos) + 2 intentos de 3 llamadas
    assert.equal(summary.calls, 1 + 2 + 1 + 2 * SEND_CALLS);
    assert.equal(calls.n + resend.state.requests.length, summary.calls);
    assert.deepEqual(store.rows("SELECT order_id FROM email_log WHERE status = 'enviado' ORDER BY order_id").map((row) => row.order_id), [...fresh].sort());
    assert.equal(count(`order_id IN ('${old}', '${pending}')`), 0);
    // La corrida siguiente no repite nada
    const again = await runEmailQueue(store.d1, config(), { now });
    assert.deepEqual([again.created, again.attempts], [0, 0]);
    assert.equal(resend.state.requests.length, 2);
  });

  test('Presupuesto: nunca pasa del límite que le deja la reconciliación, ni de 47', async () => {
    for (let index = 0; index < 20; index += 1) await createAccessSend(store.d1, await paidOrder(), clock);
    // Lo que dejó una reconciliación que usó 30 llamadas
    const { calls, db } = counted();
    const first = await runEmailQueue(db, config(), { now, limit: CALL_LIMIT - 30 });
    assert.equal(first.stopped, 'presupuesto');
    assert.ok(first.calls <= CALL_LIMIT - 30);
    assert.equal(calls.n + resend.state.requests.length, first.calls);
    assert.equal(first.sent, Math.floor((CALL_LIMIT - 30 - 2) / SEND_CALLS));
    // Sin límite indicado o con uno mayor: 47 como máximo
    const second = await runEmailQueue(store.d1, config(), { now, limit: 500 });
    assert.ok(second.calls <= CALL_LIMIT);
    assert.equal(second.sent, 20 - first.sent);
    // Sin llamadas disponibles no toca nada
    const before = store.rows('SELECT * FROM email_log ORDER BY id');
    const none = await runEmailQueue(store.d1, config(), { now, limit: 0 });
    assert.deepEqual([none.calls, none.stopped], [0, 'presupuesto']);
    assert.deepEqual(store.rows('SELECT * FROM email_log ORDER BY id'), before);
  });

  test('Hora límite: no empieza nada después; un error de cuota pausa la fase', async () => {
    for (let index = 0; index < 3; index += 1) await createAccessSend(store.d1, await paidOrder(), clock);
    const late = await runEmailQueue(store.d1, config(), { now, deadline: clock });
    assert.deepEqual([late.calls, late.stopped], [0, 'hora límite']);
    Object.assign(resend.state, { mode: 'error', status: 429, name: 'daily_quota_exceeded' });
    const paused = await runEmailQueue(store.d1, config(), { now });
    assert.deepEqual([paused.attempts, paused.failed, paused.stopped], [1, 1, 'pausa']);
    assert.equal(resend.state.requests.length, 1);
    assert.equal(count("status = 'pendiente' AND attempts = 0"), 2);
  });

  test('Reintenta los fallidos vencidos y retoma una reserva vencida; respeta los que todavía no vencen', async () => {
    const ids = [];
    for (let index = 0; index < 3; index += 1) ids.push((await createAccessSend(store.d1, await paidOrder(), clock)).id);
    Object.assign(resend.state, { mode: 'error', status: 500, name: 'application_error' });
    await runEmailQueue(store.d1, config(), { now });
    assert.equal(count("status = 'fallido'"), 3);
    resend.state.mode = 'ok';
    clock += 15 * MIN - 1;
    assert.equal((await runEmailQueue(store.d1, config(), { now })).attempts, 0);
    // Uno quedó tomado por un proceso que murió: la reserva vence a los 10 minutos
    store.db.prepare("UPDATE email_log SET status = 'enviando', lease_id = ?, lease_until = ?, next_attempt_at = NULL WHERE id = ?").run('f'.repeat(32), iso(clock - 1), ids[0]);
    clock += 1;
    const summary = await runEmailQueue(store.d1, config(), { now });
    assert.equal(summary.sent, 3);
    assert.equal(count("status = 'enviado'"), 3);
    assert.equal(new Set(resend.state.delivered.map((item) => item.key)).size, 3);
  });

  test('Recuperación trabada en enviando con la reserva vencida: se cierra como incierta, sin reintento ni envío', async () => {
    const order = await paidOrder();
    const make = (leaseUntil) => {
      const id = randomBytes(16).toString('hex');
      const at = iso(clock - 20 * MIN);
      store.db.prepare(`INSERT INTO email_log (id, kind, recovery_request_id, email_hash, send_key, status, attempts, next_attempt_at, created_at, updated_at)
        VALUES (?, 'recuperacion', 1, ?, ?, 'pendiente', 0, ?, ?, ?)`).run(id, 'a'.repeat(64), randomBytes(16).toString('hex'), at, at, at);
      store.db.prepare('INSERT INTO email_log_orders (email_id, order_id, access_version, position) VALUES (?, ?, 1, 1)').run(id, order);
      store.db.prepare('UPDATE email_log SET content_sealed_at = ?, order_count = 1 WHERE id = ?').run(at, id);
      store.db.prepare("UPDATE email_log SET status = 'enviando', lease_id = ?, lease_until = ?, attempts = 1, next_attempt_at = NULL WHERE id = ?").run('e'.repeat(32), leaseUntil, id);
      return id;
    };
    const stuck = make(iso(clock - 1));
    const active = make(iso(clock + 5 * MIN));
    const summary = await runEmailQueue(store.d1, config(), { now });
    assert.equal(summary.closed, 1);
    const closed = store.rows('SELECT status, error_class, error_code, lease_id, next_attempt_at FROM email_log WHERE id = ?', stuck)[0];
    assert.deepEqual(closed, { status: 'fallido', error_class: 'incierto', error_code: 'reserva_vencida', lease_id: null, next_attempt_at: null });
    assert.equal(store.rows('SELECT status FROM email_log WHERE id = ?', active)[0].status, 'enviando');
    // Ninguna recuperación se manda desde el Cron (el acceso del pedido sí se crea y se manda)
    assert.ok(resend.state.requests.every((request) => request.body.subject === 'Tu compra en JFitness: enlace de descarga'));
    clock += DAY();
    await runEmailQueue(store.d1, config(), { now });
    assert.equal(store.rows('SELECT status FROM email_log WHERE id = ?', stuck)[0].status, 'fallido');
  });
});

describe('Recuperaciones abandonadas', () => {
  // Recuperación con su contenido cerrado, como la deja /mis-compras, creada `ago` milisegundos antes
  async function recovery(ago, { status = 'pendiente' } = {}) {
    const order = await paidOrder();
    const id = randomBytes(16).toString('hex');
    const at = iso(clock - ago);
    store.db.prepare(`INSERT INTO email_log (id, kind, recovery_request_id, email_hash, send_key, status, attempts, next_attempt_at, created_at, updated_at)
      VALUES (?, 'recuperacion', 1, ?, ?, 'pendiente', 0, ?, ?, ?)`).run(id, 'a'.repeat(64), randomBytes(16).toString('hex'), at, at, at);
    store.db.prepare('INSERT INTO email_log_orders (email_id, order_id, access_version, position) VALUES (?, ?, 1, 1)').run(id, order);
    store.db.prepare('UPDATE email_log SET content_sealed_at = ?, order_count = 1 WHERE id = ?').run(at, id);
    if (status === 'enviando') store.db.prepare("UPDATE email_log SET status = 'enviando', lease_id = ?, lease_until = ?, attempts = 1, next_attempt_at = NULL WHERE id = ?").run('e'.repeat(32), iso(clock + 5 * MIN), id);
    if (status === 'enviado') store.db.prepare("UPDATE email_log SET status = 'enviado', attempts = 1, next_attempt_at = NULL, sent_at = ? WHERE id = ?").run(at, id);
    return id;
  }
  const state = (id) => store.rows('SELECT status, attempts, error_class, error_code, next_attempt_at, lease_id FROM email_log WHERE id = ?', id)[0];

  test('Una pendiente de más de 10 minutos se cierra como fallida sin intento; las recientes, las tomadas y las cerradas no cambian; dos corridas a la vez la cierran una sola vez', async () => {
    const old = await recovery(10 * MIN);
    const older = await recovery(3 * DAY());
    const recent = await recovery(10 * MIN - 1);
    const taken = await recovery(30 * MIN, { status: 'enviando' });
    const done = await recovery(30 * MIN, { status: 'enviado' });
    const before = { recent: state(recent), taken: state(taken), done: state(done) };
    // Los pedidos de las recuperaciones tienen su email de acceso aparte: que la corrida no los mande
    const quiet = { ...config(), api: 'http://127.0.0.1:1' };
    const [first, second] = await Promise.all([runEmailQueue(store.d1, quiet, { now, limit: 2 }), runEmailQueue(store.d1, quiet, { now, limit: 2 })]);
    assert.equal(first.abandoned + second.abandoned, 2);
    for (const id of [old, older]) {
      assert.deepEqual(state(id), { status: 'fallido', attempts: 0, error_class: 'temporal', error_code: 'sin_intento', next_attempt_at: null, lease_id: null });
    }
    assert.deepEqual({ recent: state(recent), taken: state(taken), done: state(done) }, before);
    // Nunca se intenta mandar ni se reabre: una fila final no cambia (disparador de 0007)
    assert.equal(resend.state.requests.length, 0);
    assert.throws(() => store.db.prepare("UPDATE email_log SET status = 'pendiente', next_attempt_at = ? WHERE id = ?").run(iso(clock), old), /terminado no cambia/);
    // La reciente se cierra cuando pasa el plazo
    clock += 1;
    assert.equal((await runEmailQueue(store.d1, quiet, { now, limit: 2 })).abandoned, 1);
    assert.equal(state(recent).error_code, 'sin_intento');
  });
});

function DAY() { return 24 * 60 * MIN; }
