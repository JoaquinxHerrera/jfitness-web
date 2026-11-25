// Pruebas de la etapa D2.3 sin Worker: recuperación de compras (/mis-compras, src/lib/recovery.ts).
// Límites de solicitudes, contenido y cupos del envío, y la solicitud completa contra Resend simulado.
// SQLite en memoria con las migraciones reales y secretos sintéticos.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { revokeAccess, verifyCredential } from '../../src/lib/access.ts';
import { createAccessSend, EMAIL_TIMEOUT_MS } from '../../src/lib/email.ts';
import { runEmailQueue } from '../../src/lib/email-queue.ts';
import { applyPayment } from '../../src/lib/payments.ts';
import {
  admitRecovery, createRecoverySend, MAX_RECOVERY_ORDERS, RECOVERY_LIMITS, RECOVERY_SEND_LIMITS, recoveryEmailHash, recoveryIpHash, requestRecovery,
} from '../../src/lib/recovery.ts';
import { memoryD1 } from './d1-memory.mjs';
import { startResend } from './resend-mock.mjs';

const SECRET = randomBytes(32).toString('base64url');
const MP = { token: 'TEST-x', api: 'http://127.0.0.1:1', siteUrl: null, collectorId: '777' };
const MIN = 60_000;
const HOUR = 60 * MIN;
let resend;
let store;
let counter = 0;
const T0 = Date.now();

before(async () => { resend = await startResend(); });
after(async () => { await resend.close(); });
beforeEach(() => {
  store = memoryD1();
  resend.reset();
});

const config = () => ({ apiKey: 're_prueba', api: resend.base, from: 'JFitness <tienda@example.com>', storeUrl: 'https://tienda.example', secret: SECRET, timeoutMs: EMAIL_TIMEOUT_MS });
const iso = (time) => new Date(time).toISOString();
const count = (table, where = '1 = 1') => store.rows(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0].n;
const hash = (email) => recoveryEmailHash(email, SECRET);

// Pedido pagado de un email; paid_at en minutos relativos para ordenar (más alto = más reciente)
async function paidOrder(email, minutes = 0) {
  counter += 1;
  const id = counter.toString(16).padStart(32, 'a');
  store.db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES (?, ?, 'pending', 1000, ?)").run(id, email, `h${id}`);
  store.db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES (?, ?, 'guia', 'Guía', 1000)").run(`i${id}`, id);
  const payment = { id: String(60000 + counter), status: 'approved', statusDetail: 'accredited', amountCents: 1000, refundedCents: 0, currency: 'ARS', collectorId: '777',
    externalReference: id, dateCreated: null, dateApproved: '2026-11-24T12:00:00.000Z', updatedAt: iso(T0 + counter * MIN) };
  await applyPayment(store.d1, MP, payment, 'retorno');
  store.db.prepare("UPDATE orders SET paid_at = datetime('2026-11-01 00:00:00', ? || ' minutes') WHERE id = ?").run(String(minutes), id);
  return { id, payment };
}

describe('Límites de solicitudes', () => {
  test('Por email: 3 por hora y 5 cada 24 horas; cuentan solo las admitidas', async () => {
    const email = await hash('yo@example.com');
    const ip = (n) => `ip-${n}`;
    const admitted = [];
    // 4 seguidas: entran 3
    for (let index = 0; index < 4; index += 1) admitted.push(await admitRecovery(store.d1, email, ip(index), T0));
    assert.deepEqual(admitted.map((id) => id !== null), [true, true, true, false]);
    assert.equal(count('recovery_requests'), 3);
    assert.ok(admitted.slice(0, 3).every(Number.isInteger));
    // Una hora después entran 2 más (5 en 24 horas) y la sexta no
    const later = [];
    for (let index = 0; index < 3; index += 1) later.push(await admitRecovery(store.d1, email, ip(10 + index), T0 + HOUR + MIN));
    assert.deepEqual(later.map((id) => id !== null), [true, true, false]);
    // Otro email no se ve afectado
    assert.notEqual(await admitRecovery(store.d1, await hash('otra@example.com'), ip(20), T0 + HOUR + MIN), null);
    // Pasadas 24 horas de las primeras, vuelve a entrar
    assert.notEqual(await admitRecovery(store.d1, email, ip(30), T0 + 24 * HOUR + 2 * MIN), null);
  });

  test('Por IP: 10 por hora; en total: 60 por hora; lo de más de 48 horas se borra', async () => {
    const ip = await recoveryIpHash('198.51.100.7', SECRET);
    const results = [];
    for (let index = 0; index < 11; index += 1) results.push(await admitRecovery(store.d1, await hash(`e${index}@example.com`), ip, T0));
    assert.equal(results.filter((id) => id !== null).length, RECOVERY_LIMITS.perIpHour);
    // Total: con IPs y emails distintos, 60 por hora
    let total = count('recovery_requests');
    for (let index = 0; total < 70 && index < 70; index += 1) {
      if (await admitRecovery(store.d1, await hash(`g${index}@example.com`), `otra-${index}`, T0) !== null) total += 1;
    }
    assert.equal(count('recovery_requests'), RECOVERY_LIMITS.globalHour);
    // 49 horas después: se borran todas al admitir la siguiente
    assert.notEqual(await admitRecovery(store.d1, await hash('nueva@example.com'), 'ip-nueva', T0 + 49 * HOUR), null);
    assert.equal(count('recovery_requests'), 1);
  });

  test('A la vez: 25 solicitudes del mismo email admiten exactamente 3', async () => {
    const email = await hash('simultaneo@example.com');
    const results = await Promise.all(Array.from({ length: 25 }, (_, index) => admitRecovery(store.d1, email, `ip-${index}`, T0)));
    assert.equal(results.filter((id) => id !== null).length, 3);
    assert.equal(count('recovery_requests'), 3);
  });

  test('Hashes: con etiqueta propia, sin el email ni la IP en claro', async () => {
    const email = await hash('yo@example.com');
    assert.match(email, /^[0-9a-f]{64}$/);
    assert.notEqual(email, await recoveryEmailHash('yo@example.com', randomBytes(32).toString('base64url')));
    const ip = await recoveryIpHash('198.51.100.7', SECRET);
    assert.notEqual(ip, await recoveryIpHash('198.51.100.8', SECRET));
    assert.ok(!email.includes('yo') && !ip.includes('198'));
  });
});

describe('Envío de recuperación', () => {
  test('Solo los pedidos con derecho a descargar de ese email, del más reciente al más antiguo, hasta 20, con su versión actual', async () => {
    const mine = [];
    for (let index = 0; index < MAX_RECOVERY_ORDERS + 2; index += 1) mine.push((await paidOrder('yo@example.com', index)).id);
    await revokeAccess(store.d1, mine[21]); // el más reciente, versión 2
    const { payment: refunded } = await paidOrder('yo@example.com', 100);
    await applyPayment(store.d1, MP, { ...refunded, status: 'refunded', statusDetail: 'refunded', refundedCents: 1000, updatedAt: iso(T0 + 999 * MIN) }, 'retorno');
    await paidOrder('otra@example.com', 200);
    store.db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES (?, 'yo@example.com', 'pending', 1000, 'hp')").run('9'.repeat(32));
    const send = await createRecoverySend(store.d1, 1, await hash('yo@example.com'), 'yo@example.com', T0);
    assert.equal(send.status, 'pendiente');
    const content = store.rows('SELECT order_id, access_version, position FROM email_log_orders WHERE email_id = ? ORDER BY position', send.id);
    assert.equal(content.length, MAX_RECOVERY_ORDERS);
    assert.deepEqual(content.map((row) => row.order_id), [...mine].reverse().slice(0, 20));
    assert.deepEqual(content.map((row) => row.position), Array.from({ length: 20 }, (_, index) => index + 1));
    assert.equal(content[0].access_version, 2);
    assert.ok(content.slice(1).every((row) => row.access_version === 1));
    const row = store.rows('SELECT * FROM email_log WHERE id = ?', send.id)[0];
    assert.deepEqual([row.kind, row.status, row.order_count, row.recovery_request_id, row.order_id], ['recuperacion', 'pendiente', 20, 1, null]);
    assert.equal(row.email_hash, await hash('yo@example.com'));
    assert.ok(row.content_sealed_at);
    assert.ok(!JSON.stringify(store.rows('SELECT * FROM email_log')).includes('yo@example.com'));
  });

  test('Sin pedidos con derecho: no crea ningún envío', async () => {
    await paidOrder('otra@example.com');
    assert.deepEqual(await createRecoverySend(store.d1, 1, await hash('nadie@example.com'), 'nadie@example.com', T0), { status: 'sin_pedidos' });
    assert.equal(count('email_log'), 0);
  });

  test('Cupos: 5 por hora, 20 cada 24 horas y menos de 80 envíos en total; sin cupo queda omitido; los emails de acceso nunca se bloquean', async () => {
    await paidOrder('yo@example.com');
    const make = async (time) => (await createRecoverySend(store.d1, 1, await hash('yo@example.com'), 'yo@example.com', time)).status;
    const hourly = [];
    for (let index = 0; index < RECOVERY_SEND_LIMITS.perHour + 1; index += 1) hourly.push(await make(T0));
    assert.deepEqual(hourly, ['pendiente', 'pendiente', 'pendiente', 'pendiente', 'pendiente', 'omitido']);
    const omitted = store.rows("SELECT error_class, next_attempt_at, content_sealed_at, order_count FROM email_log WHERE status = 'omitido'")[0];
    assert.deepEqual(omitted, { error_class: 'cupo', next_attempt_at: null, content_sealed_at: null, order_count: null });
    assert.equal(count('email_log_orders', "email_id IN (SELECT id FROM email_log WHERE status = 'omitido')"), 0);
    // Tres horas más: 15 pendientes más llegan a 20 en 24 horas; la siguiente queda omitida
    for (let hour = 1; hour <= 3; hour += 1) for (let index = 0; index < 5; index += 1) assert.equal(await make(T0 + hour * HOUR + MIN), 'pendiente');
    assert.equal(await make(T0 + 4 * HOUR + MIN), 'omitido');
    // Umbral total: con 80 envíos en 24 horas, otra recuperación queda omitida, pero el acceso se crea igual
    const fresh = memoryD1();
    store = fresh;
    await paidOrder('yo@example.com');
    for (let index = 0; index < 80; index += 1) {
      const { id } = await paidOrder(`c${index}@example.com`);
      store.db.prepare("UPDATE orders SET paid_at = datetime('now') WHERE id = ?").run(id);
      assert.equal((await createAccessSend(store.d1, id, T0)).created, true);
    }
    assert.equal(await make(T0 + MIN), 'omitido');
    const { id: another } = await paidOrder('d@example.com');
    store.db.prepare("UPDATE orders SET paid_at = datetime('now') WHERE id = ?").run(another);
    assert.equal((await createAccessSend(store.d1, another, T0 + MIN)).created, true);
  });
});

describe('Solicitud completa', () => {
  test('Un email con compras recibe un solo mensaje, solo en esa dirección, con enlaces válidos del más reciente al más antiguo', async () => {
    const older = (await paidOrder('yo@example.com', 1)).id;
    const newer = (await paidOrder('yo@example.com', 2)).id;
    await revokeAccess(store.d1, older);
    const result = await requestRecovery(store.d1, config(), { email: '  YO@Example.com ', ip: '198.51.100.7' }, T0);
    assert.equal(result.result, 'enviado');
    assert.equal(resend.state.requests.length, 1);
    const [request] = resend.state.requests;
    assert.deepEqual(request.body.to, ['yo@example.com']);
    assert.equal(request.body.subject, 'Tus compras en JFitness: enlaces de descarga');
    const links = [...request.body.text.matchAll(/https:\/\/tienda\.example\/descargas#(\S+)/g)].map((match) => match[1]);
    assert.deepEqual(links.map((item) => item.slice(0, 32)), [newer, older]);
    assert.equal(await verifyCredential(SECRET, links[0], 1), true);
    assert.equal(await verifyCredential(SECRET, links[1], 2), true);
    assert.equal(await verifyCredential(SECRET, links[1], 1), false);
    const row = store.rows("SELECT status, attempts, sent_at IS NOT NULL AS sent FROM email_log WHERE kind = 'recuperacion'")[0];
    assert.deepEqual(row, { status: 'enviado', attempts: 1, sent: 1 });
  });

  test('Email sin compras, con formato inválido, sin IP, sin configuración o fuera del límite: no se manda nada y no lanza', async () => {
    await paidOrder('yo@example.com');
    assert.deepEqual(await requestRecovery(store.d1, config(), { email: 'nadie@example.com', ip: '1.1.1.1' }, T0), { result: 'sin_pedidos' });
    assert.equal(count('recovery_requests'), 1); // la solicitud cuenta aunque no haya compras
    assert.deepEqual(await requestRecovery(store.d1, config(), { email: 'no es un email', ip: '1.1.1.1' }, T0), { result: 'email_invalido' });
    assert.deepEqual(await requestRecovery(store.d1, config(), { email: 'yo@example.com', ip: null }, T0), { result: 'sin_ip' });
    assert.deepEqual(await requestRecovery(store.d1, null, { email: 'yo@example.com', ip: '1.1.1.1' }, T0), { result: 'sin_configuracion' });
    for (let index = 0; index < 3; index += 1) await requestRecovery(store.d1, config(), { email: 'yo@example.com', ip: `2.2.2.${index}` }, T0);
    assert.deepEqual(await requestRecovery(store.d1, config(), { email: 'yo@example.com', ip: '2.2.2.9' }, T0), { result: 'limitado' });
    assert.equal(resend.state.requests.length, 3);
    // Un error de la base se registra y no se propaga
    store.state.failNextBatch = new Error('D1 no disponible');
    const original = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));
    try {
      assert.deepEqual(await requestRecovery(store.d1, config(), { email: 'yo@example.com', ip: '3.3.3.3' }, T0 + 2 * HOUR), { result: 'error' });
    } finally {
      console.error = original;
    }
    assert.deepEqual(errors, ['No se pudo procesar la recuperación de compras: D1 no disponible']);
  });

  test('Sin reintentos: una recuperación fallida queda final y el Cron nunca la intenta; una pendiente abandonada la cierra sin mandarla', async () => {
    await paidOrder('yo@example.com');
    Object.assign(resend.state, { mode: 'error', status: 500, name: 'application_error' });
    assert.equal((await requestRecovery(store.d1, config(), { email: 'yo@example.com', ip: '1.1.1.1' }, T0)).result, 'fallido');
    const failed = store.rows("SELECT status, next_attempt_at FROM email_log WHERE kind = 'recuperacion'")[0];
    assert.deepEqual(failed, { status: 'fallido', next_attempt_at: null });
    // Una recuperación que quedó pendiente (el proceso murió antes de intentarla)
    const pending = await createRecoverySend(store.d1, 2, await hash('yo@example.com'), 'yo@example.com', T0);
    assert.equal(pending.status, 'pendiente');
    resend.state.mode = 'ok';
    const requests = resend.state.requests.length;
    await runEmailQueue(store.d1, config(), { now: () => T0 + 2 * 24 * HOUR });
    assert.equal(resend.state.requests.length, requests);
    // Pasado el plazo, el Cron la cierra como fallida sin intento (email-queue.ts), sin mandar nada
    assert.deepEqual(store.rows('SELECT status, attempts, error_code FROM email_log WHERE id = ?', pending.id)[0], { status: 'fallido', attempts: 0, error_code: 'sin_intento' });
    assert.equal(store.rows("SELECT status FROM email_log WHERE kind = 'recuperacion' AND status = 'fallido'").length, 2);
  });
});
