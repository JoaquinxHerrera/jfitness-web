// Pruebas de la etapa D2.1 sin Worker: núcleo del envío de emails (src/lib/email.ts). SQLite en memoria
// con las migraciones reales (0007 y 0008 incluidas), Resend simulado en 127.0.0.1 y secretos sintéticos:
// ninguna prueba usa la base local real, la red externa ni credenciales reales.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { revokeAccess, verifyCredential } from '../../src/lib/access.ts';
import {
  attemptSend, buildMessage, claimSend, classifyResponse, createAccessSend, EMAIL_TIMEOUT_MS, emailConfig, finishSend,
  LEASE_MINUTES, MAX_AGE_MS, nextRetry, RETRY_MINUTES,
} from '../../src/lib/email.ts';
import { applyPayment } from '../../src/lib/payments.ts';
import { memoryD1 } from './d1-memory.mjs';
import { startResend } from './resend-mock.mjs';

const SECRET = randomBytes(32).toString('base64url');
const API_KEY = `re_prueba_${randomBytes(8).toString('hex')}`;
const STORE = 'https://tienda.example';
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

const config = (fields = {}) => ({ apiKey: API_KEY, api: resend.base, from: 'JFitness <tienda@example.com>', storeUrl: STORE, secret: SECRET, timeoutMs: EMAIL_TIMEOUT_MS, ...fields });
const now = () => clock;
const iso = (time) => new Date(time).toISOString();
const row = (id) => store.rows('SELECT * FROM email_log WHERE id = ?', id)[0];

function addOrder({ email = 'comprador@example.com' } = {}) {
  counter += 1;
  const id = counter.toString(16).padStart(32, 'e');
  store.db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES (?, ?, 'pending', 1000, ?)").run(id, email, `h${id}`);
  store.db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES (?, ?, 'guia', 'Guía', 1000)").run(`i${id}`, id);
  return id;
}
function approved(order, fields = {}) {
  counter += 1;
  return {
    id: String(70000 + counter), status: 'approved', statusDetail: 'accredited', amountCents: 1000, refundedCents: 0, currency: 'ARS', collectorId: '777',
    externalReference: order, dateCreated: null, dateApproved: '2026-11-23T12:00:00.000Z', updatedAt: iso(Date.now() + counter * MIN), ...fields,
  };
}
// Pedido pagado ahora (paid_at = datetime('now'), después de la fecha de corte que fijó la migración)
async function paidOrder(options) {
  const order = addOrder(options);
  const payment = approved(order);
  await applyPayment(store.d1, MP, payment, 'retorno');
  assert.equal(store.rows('SELECT status FROM orders WHERE id = ?', order)[0].status, 'paid');
  return { order, payment };
}
async function accessSend(options) {
  const { order, payment } = await paidOrder(options);
  const created = await createAccessSend(store.d1, order, clock);
  assert.equal(created.created, true);
  return { order, payment, id: created.id };
}

describe('Configuración', () => {
  const env = { RESEND_API_KEY: API_KEY, EMAIL_FROM: 'JFitness <tienda@example.com>', STORE_URL: 'https://tienda.example/', ACCESS_TOKEN_SECRET: SECRET };

  test('Completa: API de Resend real, tope de 15 s y la dirección de la tienda sin barra final', () => {
    assert.equal(EMAIL_TIMEOUT_MS, 15_000);
    const result = emailConfig(env);
    assert.deepEqual(result, { apiKey: API_KEY, api: 'https://api.resend.com', from: env.EMAIL_FROM, storeUrl: STORE, secret: SECRET, timeoutMs: 15_000 });
    // Otra API solo si es local (pruebas)
    assert.equal(emailConfig({ ...env, RESEND_API_BASE: 'http://127.0.0.1:4000' }).api, 'http://127.0.0.1:4000');
    for (const base of ['https://otro.example', 'http://localhost:4000', 'http://127.0.0.1:4000/x']) assert.equal(emailConfig({ ...env, RESEND_API_BASE: base }).api, 'https://api.resend.com');
    // http solo en esta máquina
    assert.equal(emailConfig({ ...env, STORE_URL: 'http://localhost:4321' }).storeUrl, 'http://localhost:4321');
    assert.equal(emailConfig({ ...env, STORE_URL: 'http://127.0.0.1:4321' }).storeUrl, 'http://127.0.0.1:4321');
    assert.equal(emailConfig({ ...env, EMAIL_FROM: 'tienda@example.com' }).from, 'tienda@example.com');
  });

  test('Incompleta o con otra forma: null (sin configuración no se reserva ni se intenta nada)', () => {
    for (const change of [
      { RESEND_API_KEY: undefined }, { RESEND_API_KEY: ' ' }, { RESEND_API_KEY: 're_a b' },
      { EMAIL_FROM: undefined }, { EMAIL_FROM: 'sin arroba' }, { EMAIL_FROM: 'JF <a@b.co>\r\nBcc: x@y.co' }, { EMAIL_FROM: 'JF <a@b.co' },
      { STORE_URL: undefined }, { STORE_URL: 'http://tienda.example' }, { STORE_URL: 'https://tienda.example/descargas' }, { STORE_URL: 'javascript:alert(1)' },
      { ACCESS_TOKEN_SECRET: undefined }, { ACCESS_TOKEN_SECRET: 'corto' },
    ]) assert.equal(emailConfig({ ...env, ...change }), null, JSON.stringify(change));
  });
});

describe('Creación del email de acceso', () => {
  test('Pedido pagado desde la fecha de corte: un envío pendiente, con su pedido y el contenido cerrado; repetir no crea otro', async () => {
    const { order, id } = await accessSend();
    const created = row(id);
    assert.equal(created.kind, 'acceso');
    assert.equal(created.order_id, order);
    assert.equal(created.status, 'pendiente');
    assert.equal(created.attempts, 0);
    assert.equal(created.next_attempt_at, iso(clock));
    assert.equal(created.content_sealed_at, iso(clock));
    assert.equal(created.order_count, 1);
    assert.match(created.send_key, /^[0-9a-f]{32}$/);
    assert.equal(created.email_hash, null);
    assert.deepEqual(store.rows('SELECT order_id, access_version, position FROM email_log_orders WHERE email_id = ?', id), [{ order_id: order, access_version: 1, position: 1 }]);
    assert.deepEqual(await createAccessSend(store.d1, order, clock + MIN), { created: false });
    assert.equal(store.rows('SELECT count(*) AS n FROM email_log')[0].n, 1);
  });

  test('Sin derecho o fuera de la fecha de corte: no se crea nada', async () => {
    const pending = addOrder();
    const { order: before } = await paidOrder();
    // Pagado antes de la fecha de corte (como los 4 pedidos de pruebas de la base local)
    store.db.prepare("UPDATE orders SET paid_at = datetime((SELECT access_emails_since FROM email_settings), '-1 second') WHERE id = ?").run(before);
    const { order: noDate } = await paidOrder();
    store.db.prepare('UPDATE orders SET paid_at = NULL WHERE id = ?').run(noDate);
    const { order: refunded, payment } = await paidOrder();
    await applyPayment(store.d1, MP, { ...payment, status: 'refunded', statusDetail: 'refunded', refundedCents: 1000, updatedAt: iso(Date.now() + 999 * MIN) }, 'retorno');
    for (const order of [pending, before, noDate, refunded, 'f'.repeat(32), 'no-es-un-pedido']) {
      assert.deepEqual(await createAccessSend(store.d1, order, clock), { created: false }, order);
    }
    assert.equal(store.rows('SELECT count(*) AS n FROM email_log')[0].n, 0);
    assert.equal(store.rows('SELECT count(*) AS n FROM email_log_orders')[0].n, 0);
  });
});

describe('Clasificación y calendario', () => {
  test('Respuestas de Resend: cada código y tipo con su clase', () => {
    const cases = [
      [400, 'validation_error', 'contenido'], [400, 'invalid_idempotency_key', 'configuracion'],
      [401, 'missing_api_key', 'autenticacion'], [401, 'validation_error', 'autenticacion'],
      [403, 'validation_error', 'configuracion'], [403, 'restricted_api_key', 'autenticacion'], [403, 'suspended_api_key', 'autenticacion'],
      [404, 'not_found', 'configuracion'], [405, 'method_not_allowed', 'configuracion'],
      [409, 'concurrent_idempotent_requests', 'incierto'], [409, 'invalid_idempotent_request', 'configuracion'], [409, 'resource_locked', 'temporal'],
      [422, 'missing_required_field', 'contenido'],
      [429, 'rate_limit_exceeded', 'limite'], [429, 'daily_quota_exceeded', 'limite'], [429, 'monthly_quota_exceeded', 'limite'],
      [500, 'application_error', 'temporal'], [503, 'service_unavailable', 'temporal'], [503, null, 'temporal'],
      [418, null, 'incierto'], [302, null, 'incierto'],
    ];
    for (const [status, name, expected] of cases) assert.equal(classifyResponse(status, name), expected, `${status} ${name}`);
  });

  test('Reintentos: 15 y 30 minutos, 1, 2, 4 y 8 horas, después uno por día; nada más allá de 7 días', () => {
    const created = iso(clock);
    assert.deepEqual(RETRY_MINUTES, [15, 30, 60, 120, 240, 480]);
    RETRY_MINUTES.forEach((minutes, index) => assert.equal(nextRetry(created, index + 1, clock), clock + minutes * MIN));
    assert.equal(nextRetry(created, 7, clock + MIN), clock + MIN + 1440 * MIN);
    assert.equal(nextRetry(created, 9, clock + MAX_AGE_MS - 1440 * MIN), clock + MAX_AGE_MS);
    assert.equal(nextRetry(created, 9, clock + MAX_AGE_MS - 1440 * MIN + 1), null);
  });
});

describe('Envío', () => {
  test('Enviado: un solo pedido a Resend con la clave del envío, la dirección del pedido y un enlace válido; no se repite', async () => {
    const { order, id } = await accessSend({ email: 'compradora@example.com' });
    assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'enviado', errorClass: null, pause: false });
    assert.equal(resend.state.requests.length, 1);
    const [request] = resend.state.requests;
    assert.equal(request.authorization, `Bearer ${API_KEY}`);
    assert.equal(request.key, row(id).send_key);
    assert.equal(request.body.from, 'JFitness <tienda@example.com>');
    assert.deepEqual(request.body.to, ['compradora@example.com']);
    assert.equal(request.body.subject, 'Tu compra en JFitness: enlace de descarga');
    // El enlace lleva la credencial en el fragmento, firmada con la versión actual del pedido
    const link = request.body.text.match(/https:\/\/tienda\.example\/descargas#(\S+)/);
    assert.ok(link);
    assert.equal(link[1].slice(0, 32), order);
    assert.equal(await verifyCredential(SECRET, link[1], 1), true);
    assert.ok(request.body.html.includes(`href="${link[0]}"`));
    assert.ok(!/<img|track|utm_/i.test(request.body.html));
    const sent = row(id);
    assert.equal(sent.status, 'enviado');
    assert.equal(sent.attempts, 1);
    assert.equal(sent.sent_at, iso(clock));
    assert.equal(sent.provider_message_id, resend.state.delivered[0].id);
    assert.equal(sent.lease_id, null);
    assert.equal(sent.next_attempt_at, null);
    clock += 30 * MIN;
    assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'no_reservado' });
    assert.equal(resend.state.requests.length, 1);
  });

  test('Sin configuración: no se reserva ni se intenta; el envío queda pendiente', async () => {
    const { id } = await accessSend();
    const before = row(id);
    assert.deepEqual(await attemptSend(store.d1, null, id, { now }), { result: 'sin_configuracion' });
    assert.deepEqual(row(id), before);
    assert.equal(resend.state.requests.length, 0);
  });

  test('Dos intentos a la vez: uno solo reserva y manda', async () => {
    const { id } = await accessSend();
    resend.state.delayMs = 150;
    const results = await Promise.all([attemptSend(store.d1, config(), id, { now }), attemptSend(store.d1, config(), id, { now })]);
    assert.deepEqual(results.map((item) => item.result).sort(), ['enviado', 'no_reservado']);
    assert.equal(resend.state.requests.length, 1);
    assert.equal(row(id).attempts, 1);
  });

  test('Una reserva vencida se puede retomar, y el proceso viejo ya no puede cerrarla', async () => {
    const { id } = await accessSend();
    const first = await claimSend(store.d1, id, clock);
    assert.ok(first);
    // Mientras la reserva sigue vigente nadie más la toma
    assert.equal(await claimSend(store.d1, id, clock + (LEASE_MINUTES * MIN) - 1), null);
    const second = await claimSend(store.d1, id, clock + LEASE_MINUTES * MIN);
    assert.ok(second);
    assert.notEqual(second.leaseId, first.leaseId);
    assert.equal(second.sendKey, first.sendKey);
    assert.equal(await finishSend(store.d1, first, { status: 'enviado', messageId: 'viejo' }, clock + 11 * MIN), null);
    assert.equal(row(id).status, 'enviando');
    assert.equal(row(id).lease_id, second.leaseId);
    assert.equal(await finishSend(store.d1, second, { status: 'enviado', messageId: 'nuevo' }, clock + 12 * MIN), 'enviado');
    assert.equal(row(id).provider_message_id, 'nuevo');
    assert.equal(row(id).attempts, 2);
  });

  test('Error temporal: fallido con reintento a los 15 minutos y la misma clave; antes de esa hora no se toma', async () => {
    const { id } = await accessSend();
    Object.assign(resend.state, { mode: 'error', status: 500, name: 'application_error' });
    assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'fallido', errorClass: 'temporal', pause: false });
    let failed = row(id);
    assert.equal(failed.status, 'fallido');
    assert.equal(failed.error_class, 'temporal');
    assert.equal(failed.error_code, 'application_error');
    assert.equal(failed.next_attempt_at, iso(clock + 15 * MIN));
    assert.equal(failed.lease_id, null);
    resend.state.mode = 'ok';
    clock += 15 * MIN - 1;
    assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'no_reservado' });
    clock += 1;
    assert.equal((await attemptSend(store.d1, config(), id, { now })).result, 'enviado');
    failed = row(id);
    assert.equal(failed.error_class, null);
    assert.equal(failed.error_code, null);
    assert.equal(failed.attempts, 2);
    assert.deepEqual(new Set(resend.state.requests.map((item) => item.key)), new Set([failed.send_key]));
  });

  test('Cuota, clave o configuración: se reintenta y la corrida se pausa; contenido rechazado: final, sin reintentos', async () => {
    for (const [status, name, errorClass] of [[429, 'daily_quota_exceeded', 'limite'], [401, 'missing_api_key', 'autenticacion'], [403, 'validation_error', 'configuracion']]) {
      const { id } = await accessSend();
      Object.assign(resend.state, { mode: 'error', status, name });
      assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'fallido', errorClass, pause: true });
      assert.equal(row(id).next_attempt_at, iso(clock + 15 * MIN));
    }
    const { id } = await accessSend();
    Object.assign(resend.state, { mode: 'error', status: 422, name: 'missing_required_field' });
    assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'rechazado', errorClass: 'contenido', pause: false });
    assert.equal(row(id).next_attempt_at, null);
    clock += 2 * MAX_AGE_MS;
    resend.state.mode = 'ok';
    assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'no_reservado' });
    // Una fila final no se reabre (disparador de 0007)
    assert.throws(() => store.db.prepare("UPDATE email_log SET status = 'pendiente', next_attempt_at = ? WHERE id = ?").run(iso(clock), id), /terminado no cambia/);
  });

  test('Sin respuesta (tiempo agotado o conexión cortada): incierto y se reintenta', async () => {
    const { id: hang } = await accessSend();
    resend.state.mode = 'hang';
    const started = Date.now();
    assert.deepEqual(await attemptSend(store.d1, config({ timeoutMs: 200 }), hang, { now }), { result: 'fallido', errorClass: 'incierto', pause: false });
    assert.ok(Date.now() - started < 5000);
    assert.equal(row(hang).error_code, 'tiempo_agotado');
    const { id: drop } = await accessSend();
    resend.state.mode = 'drop';
    assert.equal((await attemptSend(store.d1, config(), drop, { now })).errorClass, 'incierto');
    assert.equal(row(drop).error_code, 'sin_respuesta');
  });

  test('Un 200 sin id válido no cuenta como enviado: incierto, y el reintento con la misma clave no entrega otra vez', async () => {
    for (const mode of ['no-id', 'bad-id', 'bad-json']) {
      resend.reset();
      const { id } = await accessSend();
      resend.state.mode = mode;
      assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'fallido', errorClass: 'incierto', pause: false }, mode);
      const uncertain = row(id);
      assert.equal(uncertain.status, 'fallido', mode);
      assert.equal(uncertain.error_code, 'respuesta_sin_id', mode);
      assert.equal(uncertain.sent_at, null, mode);
      assert.equal(uncertain.provider_message_id, null, mode);
      assert.equal(uncertain.next_attempt_at, iso(clock + 15 * MIN), mode);
      assert.equal(resend.state.delivered.length, 1, mode);
      // El reintento repite la clave y el cuerpo: Resend devuelve la respuesta guardada sin entregar otra vez
      resend.state.mode = 'ok';
      clock += 15 * MIN;
      assert.equal((await attemptSend(store.d1, config(), id, { now })).result, 'enviado', mode);
      assert.equal(resend.state.delivered.length, 1, mode);
      assert.equal(new Set(resend.state.requests.map((request) => request.key)).size, 1, mode);
      assert.equal(row(id).provider_message_id, resend.state.delivered[0].id, mode);
      assert.equal(row(id).attempts, 2, mode);
    }
  });

  test('Respuesta perdida: el reintento con la misma clave no entrega otra vez (idempotencia dentro de las 24 horas)', async () => {
    const { id } = await accessSend();
    // Resend lo entrega, pero la respuesta llega después del tope
    resend.state.delayMs = 400;
    assert.equal((await attemptSend(store.d1, config({ timeoutMs: 100 }), id, { now })).errorClass, 'incierto');
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(resend.state.delivered.length, 1);
    resend.state.delayMs = 0;
    clock += 15 * MIN;
    assert.equal((await attemptSend(store.d1, config(), id, { now })).result, 'enviado');
    assert.equal(resend.state.delivered.length, 1);
    assert.equal(row(id).provider_message_id, resend.state.delivered[0].id);
  });

  test('Fallas repetidas: sigue el calendario hasta agotarse a los 7 días, sin ningún intento después', async () => {
    const { id } = await accessSend();
    const created = clock;
    Object.assign(resend.state, { mode: 'error', status: 503, name: 'service_unavailable' });
    const delays = [];
    let result;
    for (let guard = 0; guard < 30; guard += 1) {
      result = (await attemptSend(store.d1, config(), id, { now })).result;
      if (result !== 'fallido') break;
      const next = Date.parse(row(id).next_attempt_at);
      delays.push((next - clock) / MIN);
      clock = next;
    }
    assert.equal(result, 'agotado');
    assert.deepEqual(delays, [15, 30, 60, 120, 240, 480, 1440, 1440, 1440, 1440, 1440, 1440]);
    const exhausted = row(id);
    assert.equal(exhausted.status, 'agotado');
    assert.equal(exhausted.next_attempt_at, null);
    assert.equal(exhausted.attempts, 13);
    assert.ok(Date.parse(exhausted.last_attempt_at) <= created + MAX_AGE_MS);
    clock += DAY();
    assert.deepEqual(await attemptSend(store.d1, config(), id, { now }), { result: 'no_reservado' });
    assert.equal(resend.state.requests.length, 13);
  });

  test('Acceso revocado o pedido sin derecho antes del intento: el envío se cancela y no se manda nada', async () => {
    const { order: revoked, id: first } = await accessSend();
    await revokeAccess(store.d1, revoked);
    assert.deepEqual(await attemptSend(store.d1, config(), first, { now }), { result: 'cancelado', errorClass: 'revocado', pause: false });
    const { payment, id: second } = await accessSend();
    await applyPayment(store.d1, MP, { ...payment, status: 'refunded', statusDetail: 'refunded', refundedCents: 1000, updatedAt: iso(Date.now() + 999 * MIN) }, 'retorno');
    assert.deepEqual(await attemptSend(store.d1, config(), second, { now }), { result: 'cancelado', errorClass: 'sin_acceso', pause: false });
    assert.equal(resend.state.requests.length, 0);
    for (const id of [first, second]) {
      assert.equal(row(id).status, 'cancelado');
      assert.equal(row(id).next_attempt_at, null);
    }
  });
});

describe('Recuperación y datos guardados', () => {
  // Envío de recuperación cerrado como lo hará /mis-compras (etapa D2.3): pedidos en las posiciones dadas
  function recoverySend(orders) {
    const id = randomBytes(16).toString('hex');
    const at = iso(clock);
    store.db.prepare(`INSERT INTO email_log (id, kind, recovery_request_id, email_hash, send_key, status, attempts, next_attempt_at, created_at, updated_at)
      VALUES (?, 'recuperacion', 1, ?, ?, 'pendiente', 0, ?, ?, ?)`).run(id, 'a'.repeat(64), randomBytes(16).toString('hex'), at, at, at);
    orders.forEach((order, index) => store.db.prepare('INSERT INTO email_log_orders (email_id, order_id, access_version, position) SELECT ?, id, access_version, ? FROM orders WHERE id = ?').run(id, index + 1, order));
    store.db.prepare('UPDATE email_log SET content_sealed_at = ?, order_count = ? WHERE id = ?').run(at, orders.length, id);
    return id;
  }

  test('Recuperación: un email con un enlace por pedido, en el orden cerrado y con la versión de cada uno; sin dirección, falla y no se reintenta', async () => {
    const { order: newer } = await paidOrder({ email: 'yo@example.com' });
    const { order: older } = await paidOrder({ email: 'yo@example.com' });
    await revokeAccess(store.d1, older); // versión 2: el enlace se firma con la versión actual
    const id = recoverySend([newer, older]);
    assert.equal((await attemptSend(store.d1, config(), id, { now, recipient: 'yo@example.com' })).result, 'enviado');
    const body = resend.state.requests[0].body;
    assert.deepEqual(body.to, ['yo@example.com']);
    assert.equal(body.subject, 'Tus compras en JFitness: enlaces de descarga');
    const links = [...body.text.matchAll(/descargas#(\S+)/g)].map((match) => match[1]);
    assert.deepEqual(links.map((item) => item.slice(0, 32)), [newer, older]);
    assert.equal(await verifyCredential(SECRET, links[0], 1), true);
    assert.equal(await verifyCredential(SECRET, links[1], 2), true);
    const missing = recoverySend([newer]);
    assert.deepEqual(await attemptSend(store.d1, config(), missing, { now }), { result: 'fallido', errorClass: 'contenido', pause: false });
    assert.equal(row(missing).next_attempt_at, null);
    clock += DAY();
    assert.deepEqual(await attemptSend(store.d1, config(), missing, { now, recipient: 'yo@example.com' }), { result: 'no_reservado' });
    assert.equal(resend.state.requests.length, 1);
  });

  test('La base nunca guarda emails, credenciales, enlaces, asuntos, cuerpos ni la clave de Resend', async () => {
    const { id: sent } = await accessSend({ email: 'privado@example.com' });
    await attemptSend(store.d1, config(), sent, { now });
    const { id: failed } = await accessSend({ email: 'privado@example.com' });
    Object.assign(resend.state, { mode: 'error', status: 500, name: 'application_error' });
    await attemptSend(store.d1, config(), failed, { now });
    const forbidden = ['privado@example.com', STORE, 'descargas#', API_KEY, SECRET, 'JFitness', 'simulado',
      ...resend.state.requests.flatMap((request) => [...request.body.text.matchAll(/descargas#(\S+)/g)].map((match) => match[1].slice(33)))];
    const dump = JSON.stringify([store.rows('SELECT * FROM email_log'), store.rows('SELECT * FROM email_log_orders')]);
    for (const text of forbidden) assert.ok(!dump.includes(text), text);
  });

  test('El mensaje es determinista: el mismo envío produce siempre el mismo cuerpo', () => {
    const links = [`${STORE}/descargas#${'a'.repeat(32)}.${'b'.repeat(43)}`];
    assert.deepEqual(buildMessage('acceso', STORE, links), buildMessage('acceso', STORE, [...links]));
    assert.ok(buildMessage('acceso', STORE, links).html.includes('&quot;') === false);
    assert.ok(buildMessage('acceso', 'https://x.example', ['https://x.example/descargas#<b>']).html.includes('#&lt;b&gt;'));
  });
});

function DAY() { return 24 * 60 * MIN; }
