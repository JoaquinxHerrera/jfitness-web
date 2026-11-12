// Pruebas del carrito y del pedido pendiente (etapa 4, paso 10). Compila la tienda en la carpeta de
// esta corrida y la levanta con Wrangler sobre datos de prueba propios: no usa dist/ ni la base local
// de trabajo. Mercado Pago todavía no participa: el pedido queda pendiente.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createHarness, root } from './harness.mjs';

const PORT = 48785;
const BASE = `http://127.0.0.1:${PORT}`;
const GUIDE = 'guia-de-definicion';
const RECIPES = 'recetas-proteicas';
const COVER = '123e4567-e89b-42d3-a456-426614174000.png';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const sellable = (price) => `status = 'published', description = 'Descripción', price_cents = ${price}, image = '/media/covers/${COVER}', archived_at = NULL`;

const harness = createHarness({ suite: 'carrito', port: PORT, inspectorPort: 48786 });
let resetFile;

const sql = (command) => harness.wrangler('d1', 'execute', 'jfitness', '--command', command);
const rows = (query) => JSON.parse(harness.wrangler('d1', 'execute', 'jfitness', '--json', '--command', query))[0].results;
const set = (id, fields) => sql(`UPDATE products SET ${fields} WHERE id = '${id}'`);
const count = (table) => rows(`SELECT COUNT(*) AS total FROM ${table}`)[0].total;

// Un navegador mínimo: guarda las cookies que recibe y manda Origin en los formularios, como Chrome
function browser() {
  const jar = new Map();
  const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const keep = (response) => {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(';');
      const [name, value] = pair.split('=');
      const expired = attributes.some((item) => /max-age=0/i.test(item) || /expires=Thu, 01 Jan 1970/i.test(item));
      if (expired || value === '') jar.delete(name.trim()); else jar.set(name.trim(), value);
    }
    return response;
  };
  return {
    jar,
    get: async (url) => keep(await fetch(`${BASE}${url}`, { redirect: 'manual', headers: { cookie: cookie() } })),
    post: async (fields, { origin = BASE } = {}) => keep(await fetch(`${BASE}/carrito`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: cookie(), origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    })),
    page: async (url) => (await keep(await fetch(`${BASE}${url}`, { redirect: 'manual', headers: { cookie: cookie() } }))).text(),
  };
}

const checkoutKey = (html) => html.match(/name="clave" value="([0-9a-f]{32})"/)?.[1];
const cartCount = (html) => Number(html.match(/data-cart-count="(\d+)"/)?.[1]);

before(async () => {
  await harness.prepare();
  execFileSync(process.execPath, [path.join(root, 'scripts', 'seed.mjs')], { cwd: root, stdio: 'ignore' });
  resetFile = path.join(harness.stateDir, 'reset.sql');
  writeFileSync(resetFile, `DROP TRIGGER IF EXISTS falla_item;\nDELETE FROM order_items;\nDELETE FROM orders;\nDELETE FROM product_files;\nDELETE FROM products;\n${readFileSync(path.join(root, 'db', 'seed.sql'), 'utf8')}`);
  const outDir = path.join(harness.stateDir, 'dist');
  await harness.stage('compilar la tienda', async () => {
    execFileSync(process.execPath, [path.join(root, 'node_modules', 'astro', 'bin', 'astro.mjs'), 'build', '--outDir', outDir], {
      cwd: root, stdio: 'pipe', timeout: 120_000, killSignal: 'SIGKILL', env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', TEMP: path.join(harness.stateDir, 'tmp'), TMP: path.join(harness.stateDir, 'tmp') },
    });
  });
  harness.wrangler('r2', 'object', 'put', `jfitness-media/covers/${COVER}`, '--pipe', '--content-type', 'image/png', { input: PNG });
  await harness.startServer({}, { config: path.join(outDir, 'server', 'wrangler.json'), readyPath: '/' });
}, { timeout: 240_000 });

after(() => harness.close());

beforeEach(() => {
  harness.wrangler('d1', 'execute', 'jfitness', '--file', resetFile);
  set(GUIDE, sellable(1250050));
  set(RECIPES, sellable(800000));
}, { timeout: 60_000 });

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
    assert.equal(response.headers.get('location'), '/carrito');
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
    // El carrito se vacía y el aviso se ve una sola vez
    assert.ok(!user.jar.has('jf_cart'));
    const done = await user.page('/carrito');
    assert.ok(done.includes('Pedido registrado.'));
    assert.ok(!done.includes(order.id));
    assert.ok(!(await user.page('/carrito')).includes('Pedido registrado.'));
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
