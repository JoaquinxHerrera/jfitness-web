// Pruebas del paso al pago (etapa 4, paso 11): preferencia de Checkout Pro contra el Mercado Pago
// simulado de mp-mock.mjs, sin internet ni credenciales reales. Confirmar el pago es del paso 12: acá
// ningún retorno cambia el pedido ni vacía el carrito.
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
  test('Éxito, pendiente y error no cambian el pedido ni vacían el carrito', async () => {
    const { user, key } = await fullCart();
    await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' });
    const [before] = rows('SELECT * FROM orders');
    const query = `?collection_id=1&collection_status=approved&payment_id=1&status=approved&external_reference=${before.id}&preference_id=${before.mp_preference_id}`;
    for (const [page, title] of [['exito', 'Estamos procesando tu pago'], ['pendiente', 'Tu pago quedó pendiente'], ['error', 'El pago no se completó']]) {
      const response = await user.get(`/compra/${page}${query}`);
      assert.equal(response.status, 200, page);
      assert.equal(response.headers.get('cache-control'), 'no-store', page);
      assert.deepEqual(response.headers.getSetCookie(), [], page);
      assert.ok((await response.text()).includes(title), page);
      assert.equal(user.jar.get('jf_cart'), `${GUIDE}.${RECIPES}`, page);
    }
    assert.deepEqual(rows('SELECT * FROM orders'), [before]);
    assert.equal((await user.get('/compra/aprobado')).status, 404);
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
  test('Sin token no hay pago; la API solo se cambia hacia 127.0.0.1 y los retornos solo con https', async () => {
    assert.equal(mercadoPagoConfig({}), null);
    assert.equal(mercadoPagoConfig({ MP_ACCESS_TOKEN: '  ' }), null);
    const api = (MP_API_BASE) => mercadoPagoConfig({ MP_ACCESS_TOKEN: 'x', MP_API_BASE }).api;
    assert.equal(api(undefined), 'https://api.mercadopago.com');
    assert.equal(api('http://127.0.0.1:48796'), 'http://127.0.0.1:48796');
    for (const other of ['http://localhost:48796', 'https://otro.example', 'http://127.0.0.1.otro.example:80', 'http://127.0.0.1:48796/x']) {
      assert.equal(api(other), 'https://api.mercadopago.com', other);
    }
    const site = (PUBLIC_SITE_URL) => mercadoPagoConfig({ MP_ACCESS_TOKEN: 'x', PUBLIC_SITE_URL }).siteUrl;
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
