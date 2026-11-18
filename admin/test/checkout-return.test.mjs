// Pruebas del límite de consultas del retorno (MVP, etapa A) sobre la tienda compilada, con Mercado
// Pago simulado. Los límites por IP y global se prueban sin Worker en payments.test.mjs.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { GUIDE, checkoutKey, storeSetup } from './store-setup.mjs';

const store = storeSetup({ suite: 'retorno', port: 48789, inspectorPort: 48790, mpPort: 48797 });
const { sql, rows, browser } = store;
const result = (html) => html.match(/data-result="([a-z_]+)"/)?.[1];
const query = (orderId, paymentId) => `?payment_id=${paymentId}&status=approved&external_reference=${orderId}`;
const paymentQueries = () => store.mp.state.requests.filter((request) => request.url.startsWith('/v1/payments/')).length;

before(() => store.start({ PUBLIC_SITE_URL: 'https://tienda.example' }), { timeout: 240_000 });
after(() => store.close());
beforeEach(() => store.reset(), { timeout: 60_000 });

async function pendingOrder() {
  const user = browser();
  await user.post({ accion: 'agregar', producto: GUIDE });
  await user.post({ accion: 'pagar', clave: checkoutKey(await user.page('/carrito')), email: 'a@b.co' });
  const [order] = rows('SELECT id FROM orders');
  return { user, order };
}

describe('Límite del retorno', () => {
  test('Sin turno no se consulta a Mercado Pago ni se muestra un estado guardado', async () => {
    const { user, order } = await pendingOrder();
    store.mp.addPayment('7001', { order: order.id, amount: 12500.5 });
    assert.equal(result(await (await user.get(`/compra/exito${query(order.id, '7001')}`)).text()), 'aprobado');
    assert.equal(paymentQueries(), 1);
    // Mismo pedido antes de 10 segundos: sin consulta y con el mensaje neutro, aunque la base diga pagado
    const again = await user.get(`/compra/exito${query(order.id, '7001')}`);
    assert.equal(result(await again.text()), 'sin_confirmar');
    assert.equal(paymentQueries(), 1);
    // Un pedido que no existe o una referencia con otra forma: nunca llegan a Mercado Pago
    for (const ref of ['f'.repeat(32), 'no-es-un-pedido', '']) {
      assert.equal(result(await (await user.get(`/compra/exito${query(ref, '7001')}`)).text()), 'sin_confirmar', ref);
    }
    assert.equal(paymentQueries(), 1);
    assert.equal(rows('SELECT count(*) AS n FROM return_checks')[0].n, 1);
  });

  test('Un pago de otro pedido se guarda, pero no cambia la página ni el carrito del pedido de la dirección', async () => {
    const { user, order } = await pendingOrder();
    const other = '0'.repeat(32);
    sql(`INSERT INTO orders (id, buyer_email, total_cents, access_token_hash) VALUES ('${other}', 'b@c.co', 1250050, 'h-otro')`);
    sql(`INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES ('i-otro', '${other}', '${GUIDE}', 'Guía', 1250050)`);
    // El pago pertenece al otro pedido, pero la dirección dice que es de este
    store.mp.addPayment('7002', { order: other, amount: 12500.5 });
    const response = await user.get(`/compra/exito${query(order.id, '7002')}`);
    assert.equal(result(await response.text()), 'sin_confirmar');
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.equal(user.jar.get('jf_cart'), GUIDE);
    const status = (id) => rows(`SELECT status FROM orders WHERE id = '${id}'`)[0].status;
    assert.deepEqual([status(other), status(order.id)], ['paid', 'pending']);
  });

  test('Un pedido pagado por un pago guardado antes no muestra aprobado si el pago de la visita no lo está', async () => {
    const { user, order } = await pendingOrder();
    // Pago guardado antes, que pudo cambiar en Mercado Pago sin que nada lo actualizara
    sql(`INSERT INTO payments (payment_id, order_id, status, status_detail, amount_cents, currency, valid, mp_updated_at)
      VALUES ('7100', '${order.id}', 'approved', 'accredited', 1250050, 'ARS', 1, '2026-01-01T00:00:00.000Z')`);
    sql(`UPDATE orders SET status = 'paid' WHERE id = '${order.id}'`);
    store.mp.addPayment('7003', { order: order.id, amount: 12500.5, status: 'rejected', detail: 'cc_rejected_other_reason' });
    const response = await user.get(`/compra/exito${query(order.id, '7003')}`);
    assert.equal(result(await response.text()), 'rechazado');
    assert.equal(paymentQueries(), 1);
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.equal(user.jar.get('jf_cart'), GUIDE);
    assert.equal(rows(`SELECT status FROM orders WHERE id = '${order.id}'`)[0].status, 'paid');
  });
});
