// Email de acceso sobre la tienda compilada (etapa D2.2): el retorno aprobado y el aviso firmado
// confirman el pago y responden sin esperar el email, que corre aparte (waitUntil) contra Resend
// simulado. Base de prueba propia, secretos sintéticos y ninguna conexión fuera de 127.0.0.1.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { verifyCredential } from '../../src/lib/access.ts';
import { startResend } from './resend-mock.mjs';
import { checkoutKey, GUIDE, storeSetup } from './store-setup.mjs';

const WEBHOOK = 'clave-de-avisos-de-la-prueba-de-email';
const RESEND_PORT = 48808;
const store = storeSetup({ suite: 'email-worker', port: 48805, inspectorPort: 48806, mpPort: 48807 });
const { rows, browser } = store;
const result = (html) => html.match(/data-result="([a-z_]+)"/)?.[1];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let resend;
let cleanup;

async function until(check, what, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`No pasó en ${ms / 1000} s: ${what}`);
    await sleep(250);
  }
}

before(async () => {
  resend = await startResend(RESEND_PORT);
  await store.start({
    PUBLIC_SITE_URL: 'https://tienda.example', MP_WEBHOOK_SECRET: WEBHOOK,
    RESEND_API_KEY: 're_prueba_worker', EMAIL_FROM: 'JFitness <tienda@example.com>', STORE_URL: 'https://tienda.example', RESEND_API_BASE: resend.base,
  });
  // email_log y email_log_orders no admiten borrar: entre pruebas se quitan sus disparadores, se vacían
  // y se vuelven a crear con la definición que dejó la migración (como payment_events en store-setup)
  const triggers = rows("SELECT sql FROM sqlite_master WHERE name IN ('email_log_orders_sin_delete', 'email_log_sin_delete') ORDER BY name");
  assert.equal(triggers.length, 2);
  cleanup = `DROP TRIGGER email_log_orders_sin_delete;\nDROP TRIGGER email_log_sin_delete;\nDELETE FROM email_log_orders;\nDELETE FROM email_log;\n${triggers.map((row) => `${row.sql};`).join('\n')}`;
}, { timeout: 240_000 });
after(async () => {
  await store.close();
  await resend?.close();
});
beforeEach(() => {
  store.sql(cleanup);
  store.reset();
  resend.reset();
}, { timeout: 60_000 });

async function pendingOrder(email) {
  const user = browser();
  await user.post({ accion: 'agregar', producto: GUIDE });
  await user.post({ accion: 'pagar', clave: checkoutKey(await user.page('/carrito')), email });
  return { user, order: rows('SELECT id FROM orders')[0].id };
}
const link = (body) => body.text.match(/https:\/\/tienda\.example\/descargas#(\S+)/)?.[1];

describe('Email de acceso al confirmar el pago', () => {
  test('Retorno aprobado: la página responde aprobado y el email llega aparte, una vez, con un enlace válido', async () => {
    const { user, order } = await pendingOrder('compradora@example.com');
    store.mp.addPayment('7301', { order, amount: 12500.5 });
    const page = await (await user.get(`/compra/exito?payment_id=7301&status=approved&external_reference=${order}`)).text();
    assert.equal(result(page), 'aprobado');
    await until(() => resend.state.delivered.length === 1, 'el email llegó a Resend');
    const [request] = resend.state.requests;
    assert.deepEqual(request.body.to, ['compradora@example.com']);
    assert.equal(request.authorization, 'Bearer re_prueba_worker');
    const credential = link(request.body);
    assert.equal(credential.slice(0, 32), order);
    assert.equal(await verifyCredential(store.secret, credential, 1), true);
    // El HTML de la página no lleva la credencial: solo el email
    assert.ok(!page.includes(credential.slice(33)));
    const [sent] = await until(() => {
      const found = rows(`SELECT status, attempts, send_key, provider_message_id FROM email_log WHERE order_id = '${order}'`);
      return found[0]?.status === 'enviado' && found;
    }, 'el envío quedó enviado');
    assert.equal(sent.attempts, 1);
    assert.equal(sent.send_key, request.key);
    assert.equal(sent.provider_message_id, resend.state.delivered[0].id);
  }, { timeout: 120_000 });

  test('Resend no responde: la página igual responde aprobado sin esperarlo, y el envío queda incierto para el Cron', async () => {
    const { user, order } = await pendingOrder('otra@example.com');
    store.mp.addPayment('7302', { order, amount: 12500.5 });
    resend.state.mode = 'hang';
    const started = Date.now();
    const response = await user.get(`/compra/exito?payment_id=7302&status=approved&external_reference=${order}`);
    assert.equal(result(await response.text()), 'aprobado');
    // El tope de Resend es de 15 s: la página respondió antes, sin esperar el email
    assert.ok(Date.now() - started < 10_000, `la página tardó ${Date.now() - started} ms`);
    assert.equal(rows(`SELECT status FROM orders WHERE id = '${order}'`)[0].status, 'paid');
    await until(() => resend.state.requests.length === 1, 'el intento llegó a Resend');
    const [row] = await until(() => {
      const found = rows(`SELECT status, error_class, error_code, next_attempt_at FROM email_log WHERE order_id = '${order}'`);
      return found[0]?.status === 'fallido' && found;
    }, 'el envío quedó fallido', 45_000);
    assert.equal(row.error_class, 'incierto');
    assert.equal(row.error_code, 'tiempo_agotado');
    assert.ok(row.next_attempt_at);
    assert.equal(resend.state.delivered.length, 0);
  }, { timeout: 120_000 });

  test('Aviso firmado de un pago aprobado: 200 y el email de acceso llega aparte', async () => {
    const { order } = await pendingOrder('aviso@example.com');
    store.mp.addPayment('7303', { order, amount: 12500.5 });
    const requestId = 'req-email-1';
    const ts = '1763470000';
    const v1 = createHmac('sha256', WEBHOOK).update(`id:7303;request-id:${requestId};ts:${ts};`).digest('hex');
    const response = await fetch(`${store.BASE}/api/mp/aviso?data.id=7303&type=payment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://api.mercadopago.com', 'x-request-id': requestId, 'x-signature': `ts=${ts},v1=${v1}` },
      body: JSON.stringify({ id: 710001, type: 'payment', action: 'payment.updated', data: { id: '7303' } }),
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '');
    await until(() => resend.state.delivered.length === 1, 'el email llegó a Resend');
    assert.deepEqual(resend.state.requests[0].body.to, ['aviso@example.com']);
    assert.equal(link(resend.state.requests[0].body).slice(0, 32), order);
    await until(() => rows(`SELECT status FROM email_log WHERE order_id = '${order}'`)[0]?.status === 'enviado', 'el envío quedó enviado');
  }, { timeout: 120_000 });
});
