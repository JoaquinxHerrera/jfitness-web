// Pruebas de la gestión de productos contra un Worker real, con datos y secretos de prueba aislados.
// No lee admin/.dev.vars ni toca la base local de trabajo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createHarness, root } from './harness.mjs';
import { hashPassword, randomHex } from '../src/crypto.ts';
import { matchRoute } from '../src/index.ts';

const PORT = 48771;
const BASE = `http://127.0.0.1:${PORT}`;
const EMAIL = 'prueba@example.com';
const PASSWORD = randomHex(16);
const SALT = randomHex(16);
const SESSION = '__Host-jf_admin';
const LOGIN = '__Host-jf_login';
const harness = createHarness({ suite: 'productos', port: PORT, inspectorPort: 48772 });

const sql = (command) => harness.wrangler('d1', 'execute', 'jfitness', '--command', command);
const seed = () => harness.wrangler('d1', 'execute', 'jfitness', '--file', 'db/seed.sql');
const req = (url, options = {}) => fetch(`${BASE}${url}`, { redirect: 'manual', ...options });
const cookieValue = (response, name) => response.headers.getSetCookie().find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1).split(';')[0];
const csrfIn = (html) => html.match(/name="csrf" value="([0-9a-f]+)"/)[1];

let cookie, csrf;

async function login() {
  const form = await req('/login');
  const response = await req('/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `${LOGIN}=${cookieValue(form, LOGIN)}` },
    body: new URLSearchParams({ csrf: csrfIn(await form.text()), email: EMAIL, password: PASSWORD }),
  });
  assert.equal(response.status, 303);
  cookie = `${SESSION}=${cookieValue(response, SESSION)}`;
  csrf = csrfIn(await (await req('/', { headers: { cookie } })).text());
}

const page = (url) => req(url, { headers: { cookie } });
const text = async (url) => (await page(url)).text();

before(async () => {
  await harness.prepare();
  execFileSync(process.execPath, [path.join(root, 'scripts', 'seed.mjs')], { cwd: root, stdio: 'ignore' });
  await harness.startServer({
    AUTH_MODE: 'local',
    LOCAL_DEV_MARKER: 'jfitness-local-only',
    ADMIN_EMAIL: EMAIL,
    ADMIN_PASSWORD_SALT: SALT,
    ADMIN_PASSWORD_HASH: await hashPassword(PASSWORD, SALT),
    SESSION_SECRET: randomHex(),
  });
}, { timeout: 120000 });

after(() => harness.close());

// Cada prueba arranca con los productos iniciales y una sesión nueva
beforeEach(async () => {
  sql('DELETE FROM products');
  seed();
  await login();
}, { timeout: 60000 });

describe('Base de rutas y formularios', () => {
  const routes = [{ method: 'GET', path: '/' }, { method: 'GET', path: '/products/:id' }, { method: 'POST', path: '/products/:id/image' }];

  test('Un tramo variable toma su valor', () => {
    assert.deepEqual(matchRoute(routes, 'GET', '/products/abc').params, { id: 'abc' });
    assert.deepEqual(matchRoute(routes, 'POST', '/products/abc/image').params, { id: 'abc' });
  });
  test('Un tramo variable no cruza "/", no queda vacío y respeta el método', () => {
    for (const [method, pathname] of [['GET', '/products/'], ['GET', '/products/a/b'], ['POST', '/products/abc'], ['GET', '/otra/abc']]) {
      assert.equal(matchRoute(routes, method, pathname), null, `${method} ${pathname}`);
    }
  });
  test('La política solo agrega imágenes propias', async () => {
    const policy = (await page('/')).headers.get('content-security-policy');
    assert.match(policy, /^default-src 'none'; img-src 'self'; script-src 'nonce-/);
    assert.ok(!policy.includes('unsafe') && !policy.includes('data:') && !policy.includes('*'), policy);
  });
  test('Una escritura demasiado grande se rechaza y no ejecuta la acción', async () => {
    const body = new URLSearchParams({ csrf, relleno: 'x'.repeat(70 * 1024) });
    const response = await req('/logout', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body });
    assert.equal(response.status, 413);
    assert.equal((await page('/api/session')).status, 200);
  });
  test('Una escritura sin largo declarado se rechaza', async () => {
    const body = new Blob([`csrf=${csrf}`]).stream();
    const response = await req('/logout', { method: 'POST', duplex: 'half', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body });
    assert.equal(response.status, 413);
    assert.equal((await page('/api/session')).status, 200);
  });
  test('Sin sesión se rechaza antes de mirar el tamaño', async () => {
    const response = await req('/logout', { method: 'POST', headers: { 'content-type': 'text/plain', origin: BASE }, body: 'x'.repeat(70 * 1024) });
    assert.equal(response.status, 401);
  });
  test('Una escritura normal sigue funcionando, con el token en el formulario', async () => {
    const response = await req('/logout', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams({ csrf }) });
    assert.equal(response.status, 303);
    assert.equal((await page('/api/session')).status, 401);
  });
});

describe('Datos', () => {
  test('La carga inicial no pisa productos ya editados', () => {
    sql("UPDATE products SET name = 'Editado en el panel' WHERE id = 'recetas-proteicas'");
    seed();
    const out = sql("SELECT name FROM products WHERE id = 'recetas-proteicas'");
    assert.ok(out.includes('Editado en el panel'));
  });
  test('Archivar conserva el producto', () => {
    sql("UPDATE products SET archived_at = datetime('now') WHERE id = 'guia-de-definicion'");
    assert.ok(sql('SELECT COUNT(*) AS total FROM products').includes('"total": 2'));
  });
});

describe('Dashboard', () => {
  test('Da acceso a productos, y pedidos figura como próximamente', async () => {
    const html = await text('/');
    assert.match(html, /<a class="card" href="\/products"><h2>Productos<\/h2><p>2 productos<\/p>/);
    assert.match(html, /<div class="card off"><h2>Pedidos<\/h2><p>Próximamente<\/p>/);
    assert.ok(!html.includes('href="/orders"'));
  });
  test('No cuenta los archivados', async () => {
    sql("UPDATE products SET archived_at = datetime('now') WHERE id = 'guia-de-definicion'");
    assert.match(await text('/'), /<p>1 producto<\/p>/);
  });
});

describe('Listado de productos', () => {
  test('Muestra portada, nombre, categoría, precio y estado', async () => {
    sql("UPDATE products SET price_cents = 1250000, image = '/media/products/x/a.webp' WHERE id = 'guia-de-definicion'");
    const html = await text('/products');
    assert.ok(html.includes('Guía de definición'));
    assert.ok(html.includes('Guías'));
    assert.match(html, /\$\s*12\.500,00/);
    assert.ok(html.includes('Sin precio'));
    assert.ok(html.includes('<img src="/media/products/x/a.webp" alt="">'));
    assert.ok(html.includes('Sin portada'));
    assert.ok(html.includes('<span class="state draft">Borrador</span>'));
  });
  test('Los archivados solo aparecen en su filtro', async () => {
    sql("UPDATE products SET archived_at = datetime('now'), status = 'unpublished' WHERE id = 'guia-de-definicion'");
    assert.ok(!(await text('/products')).includes('Guía de definición'));
    const archived = await text('/products?estado=archived');
    assert.ok(archived.includes('Guía de definición'));
    assert.ok(archived.includes('<span class="state archived">Archivado</span>'));
    assert.ok(!archived.includes('Recetas Proteicas'));
  });
  test('Un filtro desconocido muestra los activos', async () => {
    const html = await text('/products?estado=<script>');
    assert.ok(html.includes('Recetas Proteicas'));
    assert.ok(!html.includes('<script>'));
  });
  test('Un nombre con HTML se muestra como texto', async () => {
    sql(`UPDATE products SET name = '<img src=x onerror=alert(1)>' WHERE id = 'guia-de-definicion'`);
    const html = await text('/products');
    assert.ok(!html.includes('<img src=x'));
    assert.ok(html.includes('&lt;img src=x'));
  });
  test('Sin sesión no entrega nada', async () => {
    const response = await req('/products');
    assert.equal(response.status, 303);
    assert.equal(await response.text(), '');
  });
});
