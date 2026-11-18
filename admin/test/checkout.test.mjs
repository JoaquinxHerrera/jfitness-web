// Pruebas del paso al pago (paso 11) y del retorno verificado (MVP, etapa A): preferencia de Checkout
// Pro y consulta de pagos contra el Mercado Pago simulado de mp-mock.mjs, sin internet ni credenciales
// reales. Un retorno solo cambia el pedido y el carrito con un pago verificado.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createPreference, mercadoPagoConfig, mercadoPagoDate } from '../../src/lib/mercadopago.ts';
import { GUIDE, RECIPES, checkoutKey, storeSetup } from './store-setup.mjs';

const SITE = 'https://tienda.example';
const store = storeSetup({ suite: 'pago', port: 48787, inspectorPort: 48788, mpPort: 48796 });
const { sql, rows, set, count, browser } = store;
const MP_URL = /^https:\/\/www\.mercadopago\.com\.ar\/checkout\/v1\/redirect\?pref_id=123456-pref-\d+$/;

before(() => store.start({ PUBLIC_SITE_URL: SITE }), { timeout: 240_000 });
after(() => store.close());
beforeEach(() => store.reset(), { timeout: 60_000 });

// Carrito con los dos productos y su clave de pago
async function fullCart() {
  const user = browser();
  await user.post({ accion: 'agregar', producto: GUIDE });
  await user.post({ accion: 'agregar', producto: RECIPES });
  return { user, key: checkoutKey(await user.page('/carrito')) };
}
const preferences = () => store.mp.state.requests.filter((request) => request.url === '/checkout/preferences');

describe('Preferencia de pago', () => {
  test('Lleva los ítems y el total del pedido, el email, el número de pedido y los retornos', async () => {
    const { user, key } = await fullCart();
    const response = await user.post({ accion: 'pagar', clave: key, email: 'Comprador@Example.com' });
    assert.equal(response.status, 303);
    const [order] = rows("SELECT *, checkout_expires_at > datetime('now', '+23 hours') AS vence_en_24 FROM orders");
    assert.match(response.headers.get('location'), MP_URL);
    assert.equal(order.mp_checkout_url, response.headers.get('location'));
    assert.equal(order.mp_preference_id, '123456-pref-1');
    assert.equal(order.status, 'pending');
    assert.equal(order.vence_en_24, 1);
    const [request] = preferences();
    assert.equal(request.authorization, `Bearer ${store.token}`);
    assert.deepEqual(request.body.items, [
      { id: GUIDE, title: 'Guía de definición', quantity: 1, unit_price: 12500.5, currency_id: 'ARS' },
      { id: RECIPES, title: 'Recetas Proteicas | 30 recetas altas en proteína, fáciles y ricas', quantity: 1, unit_price: 8000, currency_id: 'ARS' },
    ]);
    assert.deepEqual(request.body.payer, { email: 'comprador@example.com' });
    assert.equal(request.body.external_reference, order.id);
    assert.equal(request.body.statement_descriptor, 'JFITNESS');
    assert.equal(request.body.binary_mode, false);
    assert.equal(request.body.expires, true);
    assert.equal(request.body.expiration_date_to, mercadoPagoDate(order.checkout_expires_at));
    assert.deepEqual(request.body.back_urls, { success: `${SITE}/compra/exito`, pending: `${SITE}/compra/pendiente`, failure: `${SITE}/compra/error` });
    assert.equal(request.body.auto_return, 'approved');
    assert.equal(request.body.notification_url, `${SITE}/api/mp/aviso`);
    // Sin efectivo: queda pendiente días
    assert.deepEqual(request.body.payment_methods, { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }] });
    // El carrito se conserva hasta que el pago se confirme (paso 12)
    assert.equal(user.jar.get('jf_cart'), `${GUIDE}.${RECIPES}`);
    // Un reenvío vuelve al mismo pago sin pedir otra preferencia
    const again = await user.post({ accion: 'pagar', clave: key, email: 'Comprador@Example.com' });
    assert.equal(again.headers.get('location'), order.mp_checkout_url);
    assert.equal(preferences().length, 1);
  });
  test('Cobra lo que quedó registrado en el pedido, aunque después cambie el precio', async () => {
    const { user, key } = await fullCart();
    store.mp.state.mode = 'error';
    assert.equal((await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' })).status, 502);
    set(GUIDE, 'price_cents = 99900');
    store.mp.state.mode = 'ok';
    assert.equal((await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' })).status, 303);
    const last = preferences().at(-1);
    assert.deepEqual(last.body.items.map((item) => item.unit_price), [12500.5, 8000]);
  });
  test('Dos envíos a la vez guardan una sola preferencia y van al mismo pago', async () => {
    const { user, key } = await fullCart();
    store.mp.state.mode = 'delayed';
    const fields = { accion: 'pagar', clave: key, email: 'a@b.co' };
    const first = user.post(fields);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const second = user.post(fields);
    const responses = await Promise.all([first, second]);
    assert.deepEqual(responses.map((response) => response.status), [303, 303]);
    const [order] = rows('SELECT mp_preference_id, mp_checkout_url FROM orders');
    assert.equal(count('orders'), 1);
    assert.equal(order.mp_preference_id, '123456-pref-1');
    assert.deepEqual(responses.map((response) => response.headers.get('location')), [order.mp_checkout_url, order.mp_checkout_url]);
  });
});

describe('Fallas de Mercado Pago', () => {
  test('Si falla o responde algo inválido, el carrito sigue y el reintento usa el mismo pedido', async () => {
    const { user, key } = await fullCart();
    for (const mode of ['error', 'unauthorized', 'incomplete', 'foreign']) {
      store.mp.state.mode = mode;
      const response = await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
      assert.equal(response.status, 502, mode);
      const body = await response.text();
      assert.ok(body.includes('No pudimos conectar con Mercado Pago'), mode);
      assert.equal(checkoutKey(body), key, mode);
      assert.ok(!body.includes('otro.example'), mode);
      assert.equal(user.jar.get('jf_cart'), `${GUIDE}.${RECIPES}`, mode);
      const [order] = rows('SELECT mp_preference_id, mp_checkout_url FROM orders');
      assert.deepEqual(order, { mp_preference_id: null, mp_checkout_url: null }, mode);
    }
    store.mp.state.mode = 'ok';
    const retry = await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
    assert.equal(retry.status, 303);
    assert.match(retry.headers.get('location'), MP_URL);
    assert.equal(count('orders'), 1);
    assert.equal(count('order_items'), 2);
  });
  test('Si no responde en 10 segundos, se corta y el carrito sigue', async () => {
    const { user, key } = await fullCart();
    store.mp.state.mode = 'slow';
    const started = Date.now();
    const response = await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
    assert.equal(response.status, 502);
    assert.ok(Date.now() - started < 11_500);
    assert.equal(user.jar.get('jf_cart'), `${GUIDE}.${RECIPES}`);
    assert.equal(rows('SELECT mp_preference_id FROM orders')[0].mp_preference_id, null);
  }, { timeout: 60_000 });
  test('Un pedido vencido no vuelve a Mercado Pago', async () => {
    const { user, key } = await fullCart();
    assert.equal((await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' })).status, 303);
    sql("UPDATE orders SET checkout_expires_at = datetime('now', '-1 minute')");
    const response = await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
    assert.equal(response.status, 400);
    assert.ok((await response.text()).includes('venció'));
    assert.equal(preferences().length, 1);
  });
});

describe('Retornos', () => {
  const result = (html) => html.match(/data-result="([a-z_]+)"/)?.[1];
  const query = (order, paymentId) => `?collection_id=${paymentId}&collection_status=approved&payment_id=${paymentId}&status=approved&external_reference=${order.id}&preference_id=${order.mp_preference_id}`;
  // Cada pedido se consulta una vez cada 10 segundos: entre visitas del mismo pedido se libera el turno
  const freeTurn = () => sql('DELETE FROM return_checks');
  const paymentQueries = (id) => store.mp.state.requests.filter((request) => request.url === `/v1/payments/${id}`).length;

  test('Sin un pago verificado, ningún retorno cambia el pedido ni vacía el carrito, aunque la dirección diga aprobado', async () => {
    const { user, key } = await fullCart();
    await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
    const [before] = rows('SELECT * FROM orders');
    // Un pago que no existe, un número que no es de pago y Mercado Pago sin responder
    const cases = [['inexistente', '999', 'ok'], ['no numérico', '1;DROP', 'ok'], ['falla de MP', '999', 'error']];
    for (const [name, paymentId, mode] of cases) {
      store.mp.state.paymentMode = mode;
      freeTurn();
      for (const [page, view] of [['exito', 'sin_confirmar'], ['pendiente', 'en_proceso'], ['error', 'rechazado']]) {
        const response = await user.get(`/compra/${page}${query(before, paymentId)}`);
        assert.equal(response.status, 200, `${name} ${page}`);
        assert.equal(response.headers.get('cache-control'), 'no-store', page);
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer', page);
        assert.equal(response.headers.get('x-robots-tag'), 'noindex', page);
        assert.deepEqual(response.headers.getSetCookie(), [], `${name} ${page}`);
        assert.equal(result(await response.text()), view, `${name} ${page}`);
        assert.equal(user.jar.get('jf_cart'), `${GUIDE}.${RECIPES}`, `${name} ${page}`);
      }
    }
    assert.deepEqual(rows('SELECT * FROM orders'), [before]);
    assert.equal(count('payments'), 0);
    // El número inexistente sí llegó a Mercado Pago (una vez por turno); el no numérico, nunca
    assert.equal(paymentQueries('999'), 2);
    assert.ok(!store.mp.state.requests.some((request) => request.url.includes('DROP')));
    assert.equal((await user.get('/compra/aprobado')).status, 404);
  });

  test('Un pago aprobado y verificado marca el pedido pagado y quita del carrito solo sus productos', async () => {
    const user = browser();
    await user.post({ accion: 'agregar', producto: GUIDE });
    await user.post({ accion: 'pagar', clave: checkoutKey(await user.page('/carrito')), email: 'a@b.co' });
    await user.post({ accion: 'agregar', producto: RECIPES });
    const [order] = rows('SELECT * FROM orders');
    store.mp.addPayment('5001', { order: order.id, amount: 12500.5 });
    const response = await user.get(`/compra/exito${query(order, '5001')}`);
    assert.equal(result(await response.text()), 'aprobado');
    assert.equal(user.jar.get('jf_cart'), RECIPES);
    const [paid] = rows('SELECT status, paid_at FROM orders');
    assert.equal(paid.status, 'paid');
    assert.ok(paid.paid_at);
    assert.deepEqual(rows('SELECT payment_id, order_id, status, valid, needs_review FROM payments'), [{ payment_id: '5001', order_id: order.id, status: 'approved', valid: 1, needs_review: 0 }]);
    assert.deepEqual(rows('SELECT source, kind, status FROM payment_events'), [{ source: 'retorno', kind: 'pago', status: 'approved' }]);
    // El pago se consultó a Mercado Pago con el token de la tienda
    assert.ok(store.mp.state.requests.some((request) => request.url === '/v1/payments/5001' && request.authorization === `Bearer ${store.token}`));
    // Volver a abrir el retorno, o abrirlo desde otro navegador, no repite el evento ni toca otro carrito
    freeTurn();
    await user.get(`/compra/exito${query(order, '5001')}`);
    freeTurn();
    const other = browser();
    const again = await other.get(`/compra/error${query(order, '5001')}`);
    assert.equal(result(await again.text()), 'aprobado');
    assert.deepEqual(again.headers.getSetCookie(), []);
    assert.equal(count('payment_events'), 1);
  });

  test('Un pago pendiente, rechazado, de otra cuenta o por otro importe no da acceso ni vacía el carrito', async () => {
    const { user, key } = await fullCart();
    await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
    const [order] = rows('SELECT * FROM orders');
    const cases = [
      ['6001', { status: 'in_process', detail: 'pending_contingency' }, 'en_proceso'],
      ['6002', { status: 'rejected', detail: 'cc_rejected_other_reason' }, 'rechazado'],
      ['6003', { collector: 123 }, 'sin_confirmar'],
      ['6004', { amount: 1 }, 'sin_confirmar'],
    ];
    for (const [paymentId, fields, view] of cases) {
      freeTurn();
      store.mp.addPayment(paymentId, { order: order.id, amount: 20500.5, ...fields });
      const response = await user.get(`/compra/exito${query(order, paymentId)}`);
      assert.equal(result(await response.text()), view, paymentId);
      assert.equal(user.jar.get('jf_cart'), `${GUIDE}.${RECIPES}`, paymentId);
    }
    assert.equal(rows('SELECT status FROM orders')[0].status, 'pending');
    assert.deepEqual(rows('SELECT payment_id, valid, review_reason FROM payments ORDER BY payment_id'), [
      { payment_id: '6001', valid: 1, review_reason: null },
      { payment_id: '6002', valid: 1, review_reason: null },
      { payment_id: '6003', valid: 0, review_reason: 'pago no válido: cuenta' },
      { payment_id: '6004', valid: 0, review_reason: 'pago no válido: importe' },
    ]);
  });
});

describe('Credenciales', () => {
  test('El token solo viaja a Mercado Pago: no aparece en ninguna página ni encabezado', async () => {
    const { user, key } = await fullCart();
    store.mp.state.mode = 'unauthorized';
    const failed = await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
    const pages = [[failed, await failed.text()]];
    store.mp.state.mode = 'ok';
    const paid = await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
    pages.push([paid, await paid.text()]);
    for (const url of ['/', '/productos', `/productos/${GUIDE}`, '/carrito', '/compra/exito', '/compra/error']) {
      const response = await user.get(url);
      pages.push([response, await response.text()]);
    }
    for (const [response, body] of pages) {
      assert.ok(!body.includes(store.token), response.url);
      assert.ok(![...response.headers.values()].some((value) => value.includes(store.token)), response.url);
    }
    assert.ok(store.mp.state.requests.every((request) => request.authorization === `Bearer ${store.token}`));
  });
  test('Sin token o sin cuenta no hay pago; la API solo se cambia hacia 127.0.0.1 y los retornos solo con https', async () => {
    assert.equal(mercadoPagoConfig({}), null);
    assert.equal(mercadoPagoConfig({ MP_ACCESS_TOKEN: '  ', MP_COLLECTOR_ID: '1' }), null);
    // La cuenta no se deduce del token: sin MP_COLLECTOR_ID de solo dígitos no hay configuración
    for (const MP_COLLECTOR_ID of [undefined, '', 'abc', '12 3', '1'.repeat(21)]) {
      assert.equal(mercadoPagoConfig({ MP_ACCESS_TOKEN: 'APP_USR-1-2-3-456', MP_COLLECTOR_ID }), null, String(MP_COLLECTOR_ID));
    }
    assert.equal(mercadoPagoConfig({ MP_ACCESS_TOKEN: 'APP_USR-1-2-3-456', MP_COLLECTOR_ID: ' 789 ' }).collectorId, '789');
    const api = (MP_API_BASE) => mercadoPagoConfig({ MP_ACCESS_TOKEN: 'x', MP_COLLECTOR_ID: '1', MP_API_BASE }).api;
    assert.equal(api(undefined), 'https://api.mercadopago.com');
    assert.equal(api('http://127.0.0.1:48796'), 'http://127.0.0.1:48796');
    for (const other of ['http://localhost:48796', 'https://otro.example', 'http://127.0.0.1.otro.example:80', 'http://127.0.0.1:48796/x']) {
      assert.equal(api(other), 'https://api.mercadopago.com', other);
    }
    const site = (PUBLIC_SITE_URL) => mercadoPagoConfig({ MP_ACCESS_TOKEN: 'x', MP_COLLECTOR_ID: '1', PUBLIC_SITE_URL }).siteUrl;
    assert.equal(site(''), null);
    assert.equal(site('http://tienda.example'), null);
    assert.equal(site('https://tienda.example/'), 'https://tienda.example');
    assert.equal(mercadoPagoDate('2026-11-13 15:00:00'), '2026-11-13T12:00:00.000-03:00');
    // Sin pasar por la tienda: una respuesta con una dirección ajena se rechaza
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ id: 'p', init_point: 'https://mercadopago.com.ar.otro.example/x' }), { status: 201 });
    try {
      await assert.rejects(createPreference({ token: 'x', api: 'http://127.0.0.1:1', siteUrl: null }, { id: 'a', buyer_email: 'a@b.co', currency: 'ARS', checkout_expires_at: '2026-11-13 15:00:00', items: [] }));
    } finally {
      globalThis.fetch = fakeFetch;
    }
  });
});
