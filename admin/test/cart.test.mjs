// Pruebas del carrito y del pedido pendiente (etapa 4, paso 10). Compila la tienda en la carpeta de
// esta corrida y la levanta con Wrangler sobre datos de prueba propios: no usa dist/ ni la base local
// de trabajo. Mercado Pago es el simulado de mp-mock.mjs; lo propio del pago se prueba en
// checkout.test.mjs.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { GUIDE, RECIPES, cartCount, checkoutKey, sellable, storeSetup } from './store-setup.mjs';

const store = storeSetup({ suite: 'carrito', port: 48785, inspectorPort: 48786, mpPort: 48795 });
const { sql, rows, set, count, browser } = store;

before(() => store.start(), { timeout: 240_000 });
after(() => store.close());
beforeEach(() => store.reset(), { timeout: 60_000 });

describe('Carrito', () => {
  test('Se agrega un producto a la venta una sola vez, se ve en el carrito y se puede quitar', async () => {
    const user = browser();
    assert.equal((await user.post({ accion: 'agregar', producto: GUIDE })).status, 303);
    await user.post({ accion: 'agregar', producto: GUIDE });
    assert.equal(user.jar.get('jf_cart'), GUIDE);
    const cart = await user.page('/carrito');
    assert.ok(cart.includes('Guía de definición'));
    assert.match(cart, /\$\s*12\.500,50/);
    assert.equal(cartCount(cart), 1);
    assert.ok((await user.page(`/productos/${GUIDE}`)).includes('Ya está en el carrito'));
    assert.ok((await user.page(`/productos/${RECIPES}`)).includes('Agregar al carrito'));
    assert.equal((await user.post({ accion: 'quitar', producto: GUIDE })).status, 303);
    assert.ok(!user.jar.has('jf_cart'));
    assert.ok((await user.page('/carrito')).includes('Tu carrito está vacío.'));
  });
  test('Lo que no está a la venta no entra, aunque se escriba a mano en la cookie', async () => {
    set(RECIPES, `${sellable(800000)}, status = 'draft'`);
    const user = browser();
    for (const producto of [RECIPES, 'no-existe', '../x', '']) await user.post({ accion: 'agregar', producto });
    assert.ok(!user.jar.has('jf_cart'));
    // Cookie manipulada: un borrador, valores con otra forma y repetidos
    user.jar.set('jf_cart', `${RECIPES}.${GUIDE}.${GUIDE}.%3Cscript%3E.${'a'.repeat(80)}`);
    const cart = await user.page('/carrito');
    assert.ok(cart.includes('Guía de definición'));
    assert.ok(!cart.includes('Recetas Proteicas'));
    assert.equal(cartCount(cart), 1);
    assert.equal(user.jar.get('jf_cart'), GUIDE);
  });
  test('El embudo cuenta las visitas a la ficha (sin robots) y lo que de verdad entra al carrito, solo con día, producto y paso', async () => {
    const user = browser();
    const chrome = { 'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' };
    for (let i = 0; i < 2; i++) assert.equal((await user.get(`/productos/${GUIDE}`, chrome)).status, 200);
    await user.get(`/productos/${GUIDE}`, { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
    await user.get(`/productos/${GUIDE}`, { 'user-agent': 'WhatsApp/2.23.20.0' });
    await user.get('/productos/no-existe', chrome);
    await user.post({ accion: 'agregar', producto: GUIDE });
    await user.post({ accion: 'agregar', producto: GUIDE });
    await user.post({ accion: 'agregar', producto: 'no-existe' });
    const day = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    const expected = [{ day, product_id: GUIDE, step: 'carrito', count: 1 }, { day, product_id: GUIDE, step: 'vista', count: 2 }];
    let counted = [];
    for (let i = 0; i < 20 && JSON.stringify(counted) !== JSON.stringify(expected); i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 250));
      counted = rows('SELECT * FROM funnel_counts ORDER BY step');
    }
    assert.deepEqual(counted, expected);
  });
  test('Un producto que deja de estar a la venta desaparece del carrito', async () => {
    const user = browser();
    await user.post({ accion: 'agregar', producto: GUIDE });
    for (const state of ["status = 'unpublished'", "archived_at = datetime('now')"]) {
      set(GUIDE, `${sellable(1250050)}, ${state}`);
      const cart = await user.page('/carrito');
      assert.ok(!cart.includes('Guía de definición'), state);
      assert.equal(cartCount(cart), 0, state);
    }
  });
});

describe('Pedido pendiente', () => {
  test('Queda pendiente con el nombre y el precio de la base, aunque el formulario mande otros', async () => {
    const user = browser();
    await user.post({ accion: 'agregar', producto: GUIDE });
    await user.post({ accion: 'agregar', producto: RECIPES });
    const key = checkoutKey(await user.page('/carrito'));
    const response = await user.post({ accion: 'pagar', clave: key, email: '  Comprador@Example.com ', precio: '1', total: '1', producto: 'otro' });
    assert.equal(response.status, 303);
    assert.match(response.headers.get('location'), /^https:\/\/www\.mercadopago\.com\.ar\/checkout\//);
    const [order] = rows('SELECT * FROM orders');
    assert.equal(order.status, 'pending');
    assert.equal(order.buyer_email, 'comprador@example.com');
    assert.equal(order.total_cents, 2050050);
    assert.equal(order.currency, 'ARS');
    assert.equal(order.mp_payment_id, null);
    assert.match(order.access_token_hash, /^[0-9a-f]{64}$/);
    const items = rows(`SELECT product_id, product_name, unit_price_cents FROM order_items WHERE order_id = '${order.id}' ORDER BY product_id`);
    assert.deepEqual(items, [
      { product_id: GUIDE, product_name: 'Guía de definición', unit_price_cents: 1250050 },
      { product_id: RECIPES, product_name: 'Recetas Proteicas | 30 recetas altas en proteína, fáciles y ricas', unit_price_cents: 800000 },
    ]);
    // El carrito se conserva hasta que el pago se confirme (paso 12)
    assert.equal(user.jar.get('jf_cart'), `${GUIDE}.${RECIPES}`);
  });
  test('Un email inválido, un carrito vacío o una clave inválida no registran nada', async () => {
    const user = browser();
    const empty = await user.post({ accion: 'pagar', clave: checkoutKey(await user.page('/carrito')) ?? 'a'.repeat(32), email: 'a@b.co' });
    assert.equal(empty.status, 422);
    await user.post({ accion: 'agregar', producto: GUIDE });
    const key = checkoutKey(await user.page('/carrito'));
    for (const email of ['', 'sin-arroba', 'a@b', `${'a'.repeat(250)}@b.co`]) {
      const response = await user.post({ accion: 'pagar', clave: key, email });
      assert.equal(response.status, 422, email);
      assert.ok((await response.text()).includes('Ingresá un email válido'), email);
    }
    assert.equal((await user.post({ accion: 'pagar', clave: 'x', email: 'a@b.co' })).status, 400);
    assert.equal(count('orders'), 0);
    assert.equal(user.jar.get('jf_cart'), GUIDE);
  });
  test('Doble clic, reenvío del formulario y recarga no duplican el pedido', async () => {
    const user = browser();
    await user.post({ accion: 'agregar', producto: GUIDE });
    await user.post({ accion: 'agregar', producto: RECIPES });
    const key = checkoutKey(await user.page('/carrito'));
    const fields = { accion: 'pagar', clave: key, email: 'a@b.co' };
    // Doble clic: dos envíos iguales a la vez, con el carrito todavía lleno
    const cookie = user.jar.get('jf_cart');
    const twice = await Promise.all([user.post(fields), user.post(fields)]);
    assert.deepEqual(twice.map((response) => response.status), [303, 303]);
    // Reenvío después de registrado (el navegador repite el POST) y recargas de la página
    user.jar.set('jf_cart', cookie);
    assert.equal((await user.post(fields)).status, 303);
    await user.page('/carrito');
    await user.page('/carrito');
    assert.equal(count('orders'), 1);
    assert.equal(count('order_items'), 2);
  });
  test('El pedido y sus ítems se guardan juntos: si falla un ítem no queda nada', async () => {
    // Hace fallar el segundo ítem, después de guardar el pedido y el primero
    sql(`CREATE TRIGGER falla_item BEFORE INSERT ON order_items WHEN NEW.product_id = '${RECIPES}' BEGIN SELECT RAISE(ABORT, 'falla de prueba'); END`);
    const user = browser();
    await user.post({ accion: 'agregar', producto: GUIDE });
    await user.post({ accion: 'agregar', producto: RECIPES });
    const response = await user.post({ accion: 'pagar', clave: checkoutKey(await user.page('/carrito')), email: 'a@b.co' });
    assert.equal(response.status, 500);
    assert.ok((await response.text()).includes('No pudimos registrar el pedido'));
    assert.equal(count('orders'), 0);
    assert.equal(count('order_items'), 0);
    assert.equal(user.jar.get('jf_cart'), `${GUIDE}.${RECIPES}`);
    // Sin la falla, el mismo carrito se registra entero
    sql('DROP TRIGGER falla_item');
    assert.equal((await user.post({ accion: 'pagar', clave: checkoutKey(await user.page('/carrito')), email: 'a@b.co' })).status, 303);
    assert.equal(count('orders'), 1);
    assert.equal(count('order_items'), 2);
  });
  test('Un formulario enviado desde otro sitio se rechaza', async () => {
    const user = browser();
    assert.equal((await user.post({ accion: 'agregar', producto: GUIDE }, { origin: 'http://otro.example' })).status, 403);
    assert.ok(!user.jar.has('jf_cart'));
    await user.post({ accion: 'agregar', producto: GUIDE });
    const key = checkoutKey(await user.page('/carrito'));
    assert.equal((await user.post({ accion: 'pagar', clave: key, email: 'a@b.co' }, { origin: 'http://otro.example' })).status, 403);
    assert.equal(count('orders'), 0);
  });
});
