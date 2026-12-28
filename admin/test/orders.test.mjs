// Pruebas de las etapas E2 a E4 sin Worker: el panel mínimo entero (handleRequest en modo Access) sobre
// SQLite en memoria con las migraciones reales, con Mercado Pago y Resend simulados en 127.0.0.1.
// También la migración 0009 (reenvío) sobre una base con datos y el cierre de reenvíos en el Cron.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { after, before, beforeEach, describe, test } from 'node:test';
import { verifyCredential } from '../../src/lib/access.ts';
import { attemptSend, createAccessSend, EMAIL_TIMEOUT_MS } from '../../src/lib/email.ts';
import { runEmailQueue } from '../../src/lib/email-queue.ts';
import { applyPayment } from '../../src/lib/payments.ts';
import { clearAccessKeys } from '../src/access.ts';
import { handleRequest } from '../src/index.ts';
import { protectedRoutes } from '../src/routes.ts';
import { accessEnv, HOST, newKey, startAccess, token } from './access-mock.mjs';
import { memoryD1 } from './d1-memory.mjs';
import { COLLECTOR, startMercadoPago } from './mp-mock.mjs';
import { startResend } from './resend-mock.mjs';

const KEY = newKey('clave-panel');
const SECRET = randomBytes(32).toString('base64url');
const MP_PORT = 48821;
const MP = { token: 'TEST-panel', api: `http://127.0.0.1:${MP_PORT}`, siteUrl: null, collectorId: COLLECTOR };
let access;
let mp;
let resend;
let store;
let env;
let counter = 0;

before(async () => {
  access = await startAccess([KEY]);
  mp = await startMercadoPago(MP_PORT);
  resend = await startResend();
});
after(async () => {
  await access.close();
  await mp.close();
  await resend.close();
});
beforeEach(() => {
  clearAccessKeys();
  store = memoryD1();
  mp.reset();
  resend.reset();
  env = accessEnv(store.d1, access.certsUrl, {
    MP_ACCESS_TOKEN: MP.token, MP_COLLECTOR_ID: COLLECTOR, MP_API_BASE: MP.api,
    RESEND_API_KEY: 're_prueba_panel', EMAIL_FROM: 'tienda@example.com', STORE_URL: 'https://tienda.example', ACCESS_TOKEN_SECRET: SECRET, RESEND_API_BASE: resend.base,
  });
});

const quiet = async (fn) => { const original = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = original; } };
const call = (req) => handleRequest(req, env, protectedRoutes, 'nonce');
// Panel con sesión: el token de Access de un email permitido, su cookie y su token CSRF
async function panel() {
  const jwt = token(KEY);
  const first = await call(new Request(`https://${HOST}/`, { headers: { host: HOST, 'cf-access-jwt-assertion': jwt } }));
  const cookie = first.headers.getSetCookie().find((line) => line.startsWith('__Host-jf_admin=')).split(';')[0];
  const csrf = store.rows('SELECT csrf_token FROM admin_sessions ORDER BY created_at DESC LIMIT 1')[0].csrf_token;
  const headers = { host: HOST, 'cf-access-jwt-assertion': jwt, cookie };
  return {
    get: (path) => call(new Request(`https://${HOST}${path}`, { headers })),
    post: (path, fields = {}, { withCsrf = true } = {}) => {
      const body = new URLSearchParams({ ...(withCsrf ? { csrf } : {}), ...fields }).toString();
      return call(new Request(`https://${HOST}${path}`, {
        method: 'POST', body, headers: { ...headers, origin: `https://${HOST}`, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)) },
      }));
    },
  };
}
const audits = (action) => store.rows('SELECT actor, detail FROM admin_audit_log WHERE action = ? ORDER BY created_at', action);

function addOrder({ email = 'comprador@example.com', name = 'Guía' } = {}) {
  counter += 1;
  const id = counter.toString(16).padStart(32, 'a');
  store.db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES (?, ?, 'pending', 1000, ?)").run(id, email, `h${id}`);
  store.db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES (?, ?, 'guia', ?, 1000)").run(`item-${counter}`, id, name);
  return id;
}
const payment = (order, fields = {}) => {
  counter += 1;
  return { id: String(91000 + counter), status: 'approved', statusDetail: 'accredited', amountCents: 1000, refundedCents: 0, currency: 'ARS', collectorId: COLLECTOR,
    externalReference: order, dateCreated: null, dateApproved: '2026-11-20T12:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...fields };
};
async function paidOrder(options) {
  const order = addOrder(options);
  const paid = payment(order);
  await applyPayment(store.d1, MP, paid, 'retorno');
  return { order, payment: paid };
}
// Pedido con un pago válido en contracargo (sin acceso), y Mercado Pago informando lo que se indique
async function chargedBack({ mpStatus = 'charged_back', detail = 'settled', mpDetail = detail } = {}) {
  const { order, payment: paid } = await paidOrder();
  await applyPayment(store.d1, MP, { ...paid, status: 'charged_back', statusDetail: detail, updatedAt: '2026-01-02T00:00:00.000Z' }, 'reverificacion');
  mp.addPayment(paid.id, { order, amount: 10, status: mpStatus, detail: mpDetail });
  return { order, paymentId: paid.id };
}

describe('E2: lecturas', () => {
  test('Pedidos, filtro por estado, detalle, revisión, avisos fallidos y emails no enviados, con todo escapado', async () => {
    const { order: paid } = await paidOrder({ email: 'compra<b>@example.com', name: '<script>alert(1)</script>' });
    const pending = addOrder();
    // Pago no válido (otra cuenta): queda en revisión
    const reviewOrder = addOrder();
    await applyPayment(store.d1, MP, payment(reviewOrder, { collectorId: '999' }), 'retorno');
    store.db.prepare("INSERT INTO payment_notifications (id, source, payment_id, type, attempts, last_error) VALUES ('aviso:1', 'aviso', '5', 'payment', 3, 'respondió 500')").run();
    store.db.prepare("INSERT INTO payment_notifications (id, source, payment_id, type, attempts) VALUES ('aviso:2', 'aviso', '6', 'payment', 2)").run();
    store.db.prepare("UPDATE orders SET paid_at = datetime('now') WHERE id = ?").run(paid);
    const { id } = await createAccessSend(store.d1, paid);
    Object.assign(resend.state, { mode: 'error', status: 422, name: 'missing_required_field' });
    await attemptSend(store.d1, { apiKey: 're_x', api: resend.base, from: 'a@b.co', storeUrl: 'https://t.example', secret: SECRET, timeoutMs: EMAIL_TIMEOUT_MS }, id);
    const user = await panel();

    const list = await (await user.get('/orders')).text();
    for (const order of [paid, pending, reviewOrder]) assert.ok(list.includes(`/orders/${order}`));
    const filtered = await (await user.get('/orders?estado=paid')).text();
    assert.ok(filtered.includes(`/orders/${paid}`) && !filtered.includes(`/orders/${pending}`));
    // Un filtro desconocido muestra todos
    assert.ok((await (await user.get('/orders?estado=<x>')).text()).includes(`/orders/${pending}`));

    const detail = await (await user.get(`/orders/${paid}`)).text();
    assert.ok(detail.includes('compra&lt;b&gt;@example.com') && !detail.includes('compra<b>'));
    assert.ok(detail.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && !detail.includes('<script>alert'));
    assert.match(detail, /data-list="emails"[\s\S]*Acceso[\s\S]*rechazado/);
    assert.match(detail, /data-action="reenviar"/);
    assert.match(detail, /data-action="revocar"/);
    assert.ok(!detail.includes('data-action="restituir"'));
    assert.match(await (await user.get('/review')).text(), new RegExp(`/orders/${reviewOrder}[\\s\\S]*pago no válido: cuenta`));
    const notifications = await (await user.get('/notifications')).text();
    assert.ok(notifications.includes('aviso:1') && !notifications.includes('aviso:2'));
    assert.match(await (await user.get('/emails')).text(), new RegExp(`rechazado[\\s\\S]*|/orders/${paid}`));
    const home = await (await user.get('/')).text();
    for (const text of ['3 pedidos', '1 pago', '1 aviso', '1 email']) assert.ok(home.includes(text), text);
    // Un aviso de la dirección que no es de la lista no se muestra
    assert.ok(!(await (await user.get(`/orders/${paid}?aviso=<b>x</b>`)).text()).includes('<b>x</b>'));
  });

  test('Un pedido inexistente o con otra forma: 404', async () => {
    const user = await panel();
    for (const path of [`/orders/${'f'.repeat(32)}`, '/orders/no-es-un-pedido']) assert.equal((await user.get(path)).status, 404, path);
  });
});

describe('E3: acciones de acceso', () => {
  test('Reenviar: un envío lógico nuevo de tipo reenvio, al email del pedido, con el enlace de la versión actual; los anteriores no cambian', async () => {
    const { order } = await paidOrder({ email: 'compradora@example.com' });
    store.db.prepare("UPDATE orders SET paid_at = datetime('now') WHERE id = ?").run(order);
    await createAccessSend(store.d1, order);
    const original = store.rows("SELECT * FROM email_log WHERE kind = 'acceso'");
    const user = await panel();
    const response = await user.post(`/orders/${order}/resend`);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/orders/${order}?aviso=reenvio-enviado`);
    assert.deepEqual(store.rows("SELECT * FROM email_log WHERE kind = 'acceso'"), original);
    assert.deepEqual(store.rows("SELECT kind, status, attempts FROM email_log WHERE kind = 'reenvio'"), [{ kind: 'reenvio', status: 'enviado', attempts: 1 }]);
    const [request] = resend.state.requests;
    assert.deepEqual(request.body.to, ['compradora@example.com']);
    assert.equal(request.body.subject, 'Tu compra en JFitness: enlace de descarga');
    const credential = request.body.text.match(/descargas#(\S+)/)[1];
    assert.equal(await verifyCredential(SECRET, credential, 1), true);
    assert.deepEqual(audits('reenvio_acceso'), [{ actor: 'admin@example.com', detail: `${order} enviado` }]);
    // Se puede volver a reenviar: otro envío nuevo
    await user.post(`/orders/${order}/resend`);
    assert.equal(store.rows("SELECT count(*) AS n FROM email_log WHERE kind = 'reenvio'")[0].n, 2);
  });

  test('Reenviar sin derecho o sin configuración de email: no se crea nada', async () => {
    const pending = addOrder();
    const user = await panel();
    assert.equal((await user.post(`/orders/${pending}/resend`)).headers.get('location'), `/orders/${pending}?aviso=reenvio-sin_derecho_o_en_curso`);
    const { order } = await paidOrder();
    env = { ...env, RESEND_API_KEY: undefined };
    assert.equal((await user.post(`/orders/${order}/resend`)).headers.get('location'), `/orders/${order}?aviso=reenvio-sin_configuracion`);
    assert.equal(store.rows('SELECT count(*) AS n FROM email_log')[0].n, 0);
    assert.equal(resend.state.requests.length, 0);
  });

  test('Revocar: exige confirmación; sube la versión, los enlaces anteriores dejan de valer y un reenvío manda la versión nueva', async () => {
    const { order } = await paidOrder();
    const user = await panel();
    assert.equal((await user.post(`/orders/${order}/revoke`)).headers.get('location'), `/orders/${order}?aviso=confirmar`);
    assert.equal(store.rows('SELECT access_version FROM orders WHERE id = ?', order)[0].access_version, 1);
    assert.equal((await user.post(`/orders/${order}/revoke`, { confirmar: 'si' })).headers.get('location'), `/orders/${order}?aviso=revocado`);
    assert.equal(store.rows('SELECT access_version FROM orders WHERE id = ?', order)[0].access_version, 2);
    assert.deepEqual(audits('acceso_revocado'), [{ actor: 'admin@example.com', detail: `${order} v2` }]);
    await user.post(`/orders/${order}/resend`);
    const credential = resend.state.requests[0].body.text.match(/descargas#(\S+)/)[1];
    assert.equal(await verifyCredential(SECRET, credential, 2), true);
    assert.equal(await verifyCredential(SECRET, credential, 1), false);
  });

  test('Bloquear y desbloquear un ítem: solo del mismo pedido, auditado, y sin cambios no audita', async () => {
    const { order } = await paidOrder();
    const other = await paidOrder();
    const [{ id: item }] = store.rows('SELECT id FROM order_items WHERE order_id = ?', order);
    const user = await panel();
    assert.equal((await user.post(`/orders/${order}/items/${item}/block`)).headers.get('location'), `/orders/${order}?aviso=item-bloqueado`);
    assert.equal(store.rows('SELECT blocked FROM order_items WHERE id = ?', item)[0].blocked, 1);
    assert.equal((await user.post(`/orders/${order}/items/${item}/block`)).headers.get('location'), `/orders/${order}?aviso=item-sin-cambios`);
    // El ítem de otro pedido no se toca por esta dirección
    assert.equal((await user.post(`/orders/${other.order}/items/${item}/unblock`)).headers.get('location'), `/orders/${other.order}?aviso=item-sin-cambios`);
    assert.equal(store.rows('SELECT blocked FROM order_items WHERE id = ?', item)[0].blocked, 1);
    assert.equal((await user.post(`/orders/${order}/items/${item}/unblock`)).headers.get('location'), `/orders/${order}?aviso=item-desbloqueado`);
    assert.equal(store.rows('SELECT blocked FROM order_items WHERE id = ?', item)[0].blocked, 0);
    assert.deepEqual(audits('item_bloqueado').length + audits('item_desbloqueado').length, 2);
  });

  test('Sin el token CSRF ninguna acción cambia nada', async () => {
    const { order } = await paidOrder();
    const [{ id: item }] = store.rows('SELECT id FROM order_items WHERE order_id = ?', order);
    const user = await panel();
    for (const path of [`/orders/${order}/resend`, `/orders/${order}/revoke`, `/orders/${order}/items/${item}/block`]) {
      assert.equal((await user.post(path, { confirmar: 'si' }, { withCsrf: false })).status, 403, path);
    }
    assert.deepEqual(store.rows('SELECT access_version FROM orders WHERE id = ?', order), [{ access_version: 1 }]);
    assert.equal(store.rows('SELECT blocked FROM order_items WHERE id = ?', item)[0].blocked, 0);
    assert.equal(store.rows('SELECT count(*) AS n FROM email_log')[0].n, 0);
  });

  test('Cron: un reenvío nunca se reintenta; trabado o abandonado se cierra', async () => {
    const { order } = await paidOrder();
    const { order: other } = await paidOrder();
    // Pagados antes de la fecha de corte: el Cron no les crea el email de acceso automático, así esta
    // prueba mide solo los reenvíos
    store.db.prepare("UPDATE orders SET paid_at = '2020-01-01 00:00:00' WHERE id IN (?, ?)").run(order, other);
    const config = { apiKey: 're_x', api: resend.base, from: 'a@b.co', storeUrl: 'https://t.example', secret: SECRET, timeoutMs: EMAIL_TIMEOUT_MS };
    const { createResendSend } = await import('../../src/lib/email.ts');
    const now = Date.now();
    const stuck = (await createResendSend(store.d1, order, now - 30 * 60_000)).id;
    store.db.prepare("UPDATE email_log SET status = 'enviando', lease_id = ?, lease_until = ?, attempts = 1, next_attempt_at = NULL WHERE id = ?").run('e'.repeat(32), new Date(now - 1).toISOString(), stuck);
    const abandoned = (await createResendSend(store.d1, other, now - 30 * 60_000)).id;
    const summary = await runEmailQueue(store.d1, config, { now: () => now });
    assert.equal(summary.resends, 2);
    assert.equal(resend.state.requests.length, 0);
    const state = (id) => store.rows('SELECT status, error_class, error_code, next_attempt_at, lease_id FROM email_log WHERE id = ?', id)[0];
    assert.deepEqual(state(stuck), { status: 'fallido', error_class: 'incierto', error_code: 'reserva_vencida', next_attempt_at: null, lease_id: null });
    assert.deepEqual(state(abandoned), { status: 'fallido', error_class: 'temporal', error_code: 'sin_intento', next_attempt_at: null, lease_id: null });
    // Uno reciente sin tomar tampoco lo intenta el Cron (solo reintenta emails de acceso)
    const recent = (await createResendSend(store.d1, order, now)).id;
    await runEmailQueue(store.d1, config, { now: () => now + 60_000 });
    assert.equal(state(recent).status, 'pendiente');
    assert.equal(resend.state.requests.length, 0);
  });
});

describe('E4: restitución por contracargo', () => {
  const fields = { motivo: 'Contracargo resuelto a favor por Mercado Pago', evidencia: 'Caso 123, resolución en el panel de MP', confirmar: 'si' };

  test('Con el pago todavía en contracargo: evento con responsable, motivo y evidencia; el pago cuenta como vigente y el pedido vuelve a pagado', async () => {
    const { order, paymentId } = await chargedBack();
    assert.equal(store.rows('SELECT status FROM orders WHERE id = ?', order)[0].status, 'charged_back');
    const user = await panel();
    assert.match(await (await user.get(`/orders/${order}`)).text(), /data-action="restituir"/);
    const response = await user.post(`/orders/${order}/payments/${paymentId}/restitute`, fields);
    assert.equal(response.headers.get('location'), `/orders/${order}?aviso=restitucion-hecha`);
    // Se volvió a consultar a Mercado Pago
    assert.equal(mp.state.requests.filter((request) => request.url === `/v1/payments/${paymentId}`).length, 1);
    const [event] = store.rows("SELECT * FROM payment_events WHERE kind = 'restitucion_contracargo'");
    assert.equal(event.actor, 'admin@example.com');
    assert.equal(event.reason, fields.motivo);
    assert.equal(event.evidence_ref, fields.evidencia);
    assert.equal(event.status, 'charged_back');
    assert.equal(event.status_detail, 'settled');
    assert.equal(event.source, 'panel');
    const [paid] = store.rows('SELECT status, chargeback_restitution_event_id, chargeback_restitution_detail FROM payments WHERE payment_id = ?', paymentId);
    assert.deepEqual(paid, { status: 'charged_back', chargeback_restitution_event_id: event.id, chargeback_restitution_detail: 'settled' });
    assert.equal(store.rows('SELECT status FROM orders WHERE id = ?', order)[0].status, 'paid');
    assert.deepEqual(audits('restitucion_contracargo'), [{ actor: 'admin@example.com', detail: `${order} ${paymentId} hecha` }]);
    // Ya restituido: no se ofrece ni se puede repetir; tampoco existe una acción para deshacerla
    assert.ok(!(await (await user.get(`/orders/${order}`)).text()).includes('data-action="restituir"'));
    assert.equal((await user.post(`/orders/${order}/payments/${paymentId}/restitute`, fields)).headers.get('location'), `/orders/${order}?aviso=restitucion-no_aplica`);
    assert.equal((await user.post(`/orders/${order}/payments/${paymentId}/unrestitute`, fields)).status, 404);
    // Si Mercado Pago informa cualquier cambio, la restitución deja de aplicar (regla de 0005, sin cambios)
    await applyPayment(store.d1, MP, { ...payment(order), id: paymentId, status: 'charged_back', statusDetail: 'reimbursed', updatedAt: '2030-01-01T00:00:00.000Z' }, 'reverificacion');
    assert.equal(store.rows('SELECT chargeback_restitution_event_id FROM payments WHERE payment_id = ?', paymentId)[0].chargeback_restitution_event_id, null);
    assert.equal(store.rows('SELECT status FROM orders WHERE id = ?', order)[0].status, 'charged_back');
  });

  test('Si Mercado Pago ya no informa contracargo, la acción se cancela y el pago se actualiza normalmente', async () => {
    const { order, paymentId } = await chargedBack({ mpStatus: 'approved', mpDetail: 'accredited' });
    const user = await panel();
    assert.equal((await user.post(`/orders/${order}/payments/${paymentId}/restitute`, fields)).headers.get('location'), `/orders/${order}?aviso=restitucion-ya_no_contracargo`);
    assert.equal(store.rows("SELECT count(*) AS n FROM payment_events WHERE kind = 'restitucion_contracargo'")[0].n, 0);
    assert.equal(store.rows('SELECT status FROM payments WHERE payment_id = ?', paymentId)[0].status, 'approved');
    assert.equal(store.rows('SELECT status FROM orders WHERE id = ?', order)[0].status, 'paid');
  });

  test('Sin confirmación, con datos inválidos, sin Mercado Pago o con un pago que no aplica: no se restituye nada', async () => {
    const { order, paymentId } = await chargedBack();
    const user = await panel();
    const location = async (fieldsToSend, id = paymentId, target = order) => (await user.post(`/orders/${target}/payments/${id}/restitute`, fieldsToSend)).headers.get('location');
    assert.equal(await location({ ...fields, confirmar: '' }), `/orders/${order}?aviso=confirmar`);
    assert.equal(await location({ ...fields, motivo: 'corto' }), `/orders/${order}?aviso=restitucion-datos`);
    assert.equal(await location({ ...fields, motivo: 'x'.repeat(501) }), `/orders/${order}?aviso=restitucion-datos`);
    assert.equal(await location({ ...fields, evidencia: ' ' }), `/orders/${order}?aviso=restitucion-datos`);
    assert.equal(await location(fields, 'no-es-un-pago'), `/orders/${order}?aviso=restitucion-datos`);
    // Pago aprobado (no en contracargo) o de otro pedido
    const { order: approved, payment: approvedPayment } = await paidOrder();
    assert.equal(await location(fields, approvedPayment.id, approved), `/orders/${approved}?aviso=restitucion-no_aplica`);
    assert.equal(await location(fields, paymentId, approved), `/orders/${approved}?aviso=restitucion-no_aplica`);
    env = { ...env, MP_ACCESS_TOKEN: undefined };
    assert.equal(await location(fields), `/orders/${order}?aviso=restitucion-sin_configuracion`);
    assert.equal(mp.state.requests.length, 0);
    assert.equal(store.rows("SELECT count(*) AS n FROM payment_events WHERE kind = 'restitucion_contracargo'")[0].n, 0);
    assert.equal(store.rows('SELECT status FROM orders WHERE id = ?', order)[0].status, 'charged_back');
  });

  test('Un pago no válido en contracargo no se puede restituir; la base rechaza un puntero sin evento válido', async () => {
    const order = addOrder();
    const invalid = payment(order, { collectorId: '999', status: 'charged_back', statusDetail: 'settled' });
    await applyPayment(store.d1, MP, invalid, 'reverificacion');
    mp.addPayment(invalid.id, { order, amount: 10, status: 'charged_back', detail: 'settled', collector: 999 });
    const user = await panel();
    assert.equal((await user.post(`/orders/${order}/payments/${invalid.id}/restitute`, fields)).headers.get('location'), `/orders/${order}?aviso=restitucion-no_aplica`);
    const { paymentId } = await chargedBack();
    assert.throws(() => store.db.prepare("UPDATE payments SET chargeback_restitution_event_id = 'inventado', chargeback_restitution_detail = 'settled' WHERE payment_id = ?").run(paymentId), /restitucion no valida|FOREIGN KEY/);
  });
});

describe('Migración 0009', () => {
  test('Conserva exactamente los envíos y su contenido, y deja las reglas de 0007 y 0008 más el tipo reenvio', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    const files = readdirSync(new URL('../../migrations/', import.meta.url)).filter((file) => file.endsWith('.sql')).sort();
    const apply = (file) => { db.exec('BEGIN'); db.exec(readFileSync(new URL(`../../migrations/${file}`, import.meta.url), 'utf8')); db.exec('COMMIT'); };
    for (const file of files.filter((name) => name < '0009')) apply(file);
    db.exec("INSERT INTO categories (id, slug, name) VALUES ('g', 'g', 'G'); INSERT INTO products (id, slug, name, category_id) VALUES ('p', 'p', 'P', 'g')");
    const [a, b] = ['a'.repeat(32), 'b'.repeat(32)];
    for (const id of [a, b]) db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES (?, 'x@y.co', 'paid', 1, ?)").run(id, `h${id}`);
    const t = '2026-11-24T20:00:34.670Z';
    const insert = (id, kind, fields) => db.prepare(`INSERT INTO email_log (id, kind, order_id, recovery_request_id, email_hash, send_key, status, attempts, next_attempt_at, error_class, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(id, kind, fields.order ?? null, fields.request ?? null, fields.hash ?? null, randomBytes(16).toString('hex'),
      fields.status ?? 'pendiente', fields.status === 'omitido' ? null : t, fields.status === 'omitido' ? 'cupo' : null, t, t);
    insert('1'.repeat(32), 'acceso', { order: a });
    db.prepare('INSERT INTO email_log_orders VALUES (?, ?, 1, 1)').run('1'.repeat(32), a);
    db.prepare('UPDATE email_log SET content_sealed_at = ?, order_count = 1 WHERE id = ?').run(t, '1'.repeat(32));
    db.prepare("UPDATE email_log SET status = 'enviado', attempts = 1, next_attempt_at = NULL, sent_at = ?, provider_message_id = 'm' WHERE id = ?").run(t, '1'.repeat(32));
    insert('2'.repeat(32), 'recuperacion', { request: 1, hash: 'e'.repeat(64) });
    db.prepare('INSERT INTO email_log_orders VALUES (?, ?, 2, 1)').run('2'.repeat(32), b);
    db.prepare('INSERT INTO email_log_orders VALUES (?, ?, 1, 2)').run('2'.repeat(32), a);
    db.prepare('UPDATE email_log SET content_sealed_at = ?, order_count = 2 WHERE id = ?').run(t, '2'.repeat(32));
    insert('3'.repeat(32), 'recuperacion', { request: 2, hash: 'e'.repeat(64), status: 'omitido' });
    const dump = () => JSON.stringify([db.prepare('SELECT * FROM email_log ORDER BY id').all(), db.prepare('SELECT * FROM email_log_orders ORDER BY email_id, position').all()]);
    const before = dump();
    apply('0009_email_log_reenvio.sql');
    assert.equal(dump(), before);
    assert.equal(Object.values(db.prepare('PRAGMA integrity_check').get())[0], 'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'email_log_orders'").get().sql, /REFERENCES "email_log"\(id\)/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('email_log', 'email_log_orders')").get().n, 15);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%_nuevo'").get().n, 0);
    // Reglas: un reenvío con su pedido entra; un segundo acceso del mismo pedido, un reenvío con email_hash o
    // cerrado con otro pedido, no; un reenvío fallido es final; nada se borra
    insert('4'.repeat(32), 'reenvio', { order: a });
    db.prepare('INSERT INTO email_log_orders VALUES (?, ?, 1, 1)').run('4'.repeat(32), a);
    db.prepare('UPDATE email_log SET content_sealed_at = ?, order_count = 1 WHERE id = ?').run(t, '4'.repeat(32));
    assert.throws(() => insert('5'.repeat(32), 'acceso', { order: a }), /UNIQUE/);
    assert.throws(() => insert('6'.repeat(32), 'reenvio', { order: a, hash: 'e'.repeat(64) }), /CHECK/);
    insert('7'.repeat(32), 'reenvio', { order: a });
    db.prepare('INSERT INTO email_log_orders VALUES (?, ?, 1, 1)').run('7'.repeat(32), b);
    assert.throws(() => db.prepare('UPDATE email_log SET content_sealed_at = ?, order_count = 1 WHERE id = ?').run(t, '7'.repeat(32)), /cierre de contenido inválido/);
    db.prepare("UPDATE email_log SET status = 'enviando', lease_id = ?, lease_until = ?, attempts = 1, next_attempt_at = NULL WHERE id = ?").run('l'.repeat(32), t, '4'.repeat(32));
    db.prepare("UPDATE email_log SET status = 'fallido', lease_id = NULL, lease_until = NULL WHERE id = ?").run('4'.repeat(32));
    assert.throws(() => db.prepare("UPDATE email_log SET status = 'pendiente', next_attempt_at = ? WHERE id = ?").run(t, '4'.repeat(32)), /terminado no cambia/);
    assert.throws(() => db.prepare('DELETE FROM email_log WHERE id = ?').run('1'.repeat(32)), /no admite borrar/);
    assert.throws(() => db.prepare('DELETE FROM email_log_orders WHERE email_id = ?').run('1'.repeat(32)), /no admite borrar/);
    // Un acceso fallido sigue exigiendo su próximo intento (sin cambios para los emails de acceso)
    insert('8'.repeat(32), 'acceso', { order: b });
    db.prepare('INSERT INTO email_log_orders VALUES (?, ?, 1, 1)').run('8'.repeat(32), b);
    db.prepare('UPDATE email_log SET content_sealed_at = ?, order_count = 1 WHERE id = ?').run(t, '8'.repeat(32));
    db.prepare("UPDATE email_log SET status = 'enviando', lease_id = ?, lease_until = ?, attempts = 1, next_attempt_at = NULL WHERE id = ?").run('l'.repeat(32), t, '8'.repeat(32));
    assert.throws(() => db.prepare("UPDATE email_log SET status = 'fallido', lease_id = NULL, lease_until = NULL WHERE id = ?").run('8'.repeat(32)), /CHECK/);
  });
});

describe('Embudo', () => {
  test('Por día y producto: visitas y agregados de los contadores, pagos de los pedidos; fechas inválidas, 422', async () => {
    const { db } = store;
    const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    db.exec("INSERT INTO products (id, slug, name, category_id) VALUES ('pack', 'pack', 'Pack Completo | Todo junto', 'guias')");
    db.prepare("INSERT INTO funnel_counts (day, product_id, step, count) VALUES (?, 'guia', 'vista', 5), (?, 'guia', 'carrito', 2), (?, 'pack', 'vista', 3), ('2020-01-01', 'guia', 'vista', 9)").run(today, today, today);
    const order = (id, status, paidAt, expires, created = "datetime('now')") => {
      db.prepare(`INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash, paid_at, checkout_expires_at, created_at) VALUES (?, 'x@y.co', ?, 1000, ?, ${paidAt}, ${expires}, ${created})`).run(id, status, `h${id}`);
      db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES (?, ?, 'guia', 'Guía', 1000)").run(`i${id}`, id);
    };
    order('f1', 'paid', "datetime('now')", "datetime('now', '+1 day')");
    order('f2', 'pending', 'NULL', "datetime('now', '-1 minute')");
    order('f3', 'pending', 'NULL', "datetime('now', '+1 day')");
    order('f4', 'paid', "datetime('now', '-30 days')", 'NULL', "datetime('now', '-30 days')");
    const user = await panel();
    const page = await (await user.get('/embudo')).text();
    const cellsOf = (name) => [...new RegExp(`<tr><td class="nowrap">${today}</td><td>${name}</td>(.*?)</tr>`, 's').exec(page)[1].matchAll(/<td class="n">(\d+)/g)].map((match) => Number(match[1]));
    assert.deepEqual(cellsOf('Guía'), [5, 2, 3, 1, 1, 1]);
    assert.deepEqual(cellsOf('Pack Completo'), [3, 0, 0, 0, 0, 0]);
    assert.ok(page.includes('<a href="/embudo" aria-current="page">Embudo</a>'));
    assert.ok(!page.includes('2020-01-01') && !page.includes('x@y.co'));
    assert.match(page, /<tfoot><tr><th colspan="2">Total<\/th><th class="n">8<\/th>/);
    const old = await (await user.get('/embudo?desde=2020-01-01&hasta=2020-01-01')).text();
    assert.match(old, /<tr><td class="nowrap">2020-01-01<\/td><td>Guía<\/td><td class="n">9<\/td>/);
    for (const query of ['desde=2026-02-30&hasta=2026-03-01', 'desde=2026-03-02&hasta=2026-03-01', 'desde=2026-01-01&hasta=2026-12-31', 'desde=x']) {
      assert.equal((await user.get(`/embudo?${query}`)).status, 422, query);
    }
    assert.ok(!protectedRoutes.some((route) => route.path.startsWith('/embudo') && route.method !== 'GET'));
  });
});
