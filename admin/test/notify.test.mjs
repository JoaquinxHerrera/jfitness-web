// Avisos de Mercado Pago sobre la tienda compilada (MVP, etapa B), con Mercado Pago simulado: la ruta
// /api/mp/aviso exige la firma, guarda en la bandeja y confirma con la función única de confirmación.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { checkoutKey, GUIDE, storeSetup } from './store-setup.mjs';

const SECRET = 'clave-de-avisos-de-la-prueba';
const store = storeSetup({ suite: 'aviso', port: 48791, inspectorPort: 48792, mpPort: 48798 });
const { rows, browser } = store;

before(() => store.start({ PUBLIC_SITE_URL: 'https://tienda.example', MP_WEBHOOK_SECRET: SECRET }), { timeout: 240_000 });
after(() => store.close());
beforeEach(() => store.reset(), { timeout: 60_000 });

async function pendingOrder() {
  const user = browser();
  await user.post({ accion: 'agregar', producto: GUIDE });
  await user.post({ accion: 'pagar', clave: checkoutKey(await user.page('/carrito')), email: 'a@b.co' });
  return rows('SELECT id FROM orders')[0].id;
}

// Un aviso como los de Mercado Pago: firma sobre el número de pago, el x-request-id y la hora
function notify(paymentId, { secret = SECRET, signed = true, noticeId = 700001, method = 'POST' } = {}) {
  const requestId = `req-${noticeId}`;
  const ts = '1763470000';
  const v1 = createHmac('sha256', secret).update(`id:${paymentId};request-id:${requestId};ts:${ts};`).digest('hex');
  return fetch(`${store.BASE}/api/mp/aviso?data.id=${paymentId}&type=payment`, {
    method,
    redirect: 'manual',
    headers: {
      'content-type': 'application/json',
      // Desde otro sitio, como llega de Mercado Pago: la protección de origen de Astro no lo frena
      origin: 'https://api.mercadopago.com',
      'x-request-id': requestId,
      ...(signed ? { 'x-signature': `ts=${ts},v1=${v1}` } : {}),
    },
    body: method === 'POST' ? JSON.stringify({ id: noticeId, type: 'payment', action: 'payment.updated', data: { id: String(paymentId) } }) : undefined,
  });
}

describe('Avisos de Mercado Pago', () => {
  test('Un aviso firmado confirma el pago con Mercado Pago y marca el pedido pagado', async () => {
    const order = await pendingOrder();
    store.mp.addPayment('5101', { order, amount: 12500.5 });
    const response = await notify('5101');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), '');
    assert.equal(rows('SELECT status FROM orders')[0].status, 'paid');
    assert.deepEqual(rows('SELECT source, kind, status FROM payment_events'), [{ source: 'aviso', kind: 'pago', status: 'approved' }]);
    assert.deepEqual(rows('SELECT id, attempts, processed_at IS NOT NULL AS processed FROM payment_notifications'), [{ id: 'aviso:700001', attempts: 0, processed: 1 }]);
    // El pago quedó agendado para reverificarse
    assert.ok(rows("SELECT next_check_at FROM payments WHERE payment_id = '5101'")[0].next_check_at);
    // El mismo aviso otra vez: 200 sin volver a consultar a Mercado Pago
    assert.equal((await notify('5101')).status, 200);
    assert.equal(store.mp.state.requests.filter((request) => request.url === '/v1/payments/5101').length, 1);
  });

  test('Sin firma o con otra clave: 401, no se guarda nada y no se consulta a Mercado Pago', async () => {
    const order = await pendingOrder();
    store.mp.addPayment('5102', { order, amount: 12500.5 });
    assert.equal((await notify('5102', { signed: false })).status, 401);
    assert.equal((await notify('5102', { secret: 'otra-clave' })).status, 401);
    assert.equal((await notify('5102', { method: 'GET' })).status, 404);
    assert.equal(store.count('payment_notifications'), 0);
    assert.equal(rows('SELECT status FROM orders')[0].status, 'pending');
    assert.equal(store.mp.state.requests.filter((request) => request.url.startsWith('/v1/payments/')).length, 0);
  });

  test('Si Mercado Pago falla, responde 500 para que reintente y anota el intento', async () => {
    const order = await pendingOrder();
    store.mp.addPayment('5103', { order, amount: 12500.5 });
    store.mp.state.paymentMode = 'error';
    assert.equal((await notify('5103')).status, 500);
    assert.deepEqual(rows('SELECT attempts, processed_at, lease_run, last_error FROM payment_notifications'),
      [{ attempts: 1, processed_at: null, lease_run: null, last_error: 'respondió 500' }]);
    assert.equal(rows('SELECT status FROM orders')[0].status, 'pending');
  });
});
