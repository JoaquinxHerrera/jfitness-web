// Pruebas de productos, parte 1: rutas, datos, dashboard, listado, precio y dirección.
// Contra un Worker real, con datos y secretos de prueba aislados (ver products-setup.mjs).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { matchRoute } from '../src/index.ts';
import { parsePrice, slugify } from '../src/products.ts';
import { BASE, SEEDED, cookie, csrf, page, req, seed, setupProducts, sql, text } from './products-setup.mjs';

setupProducts({ suite: 'productos', port: 48771, inspectorPort: 48772 });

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
  // Etapa E2: pedidos, revisión, avisos y emails dejaron de ser "próximamente"
  test('Da acceso a productos y al panel de pedidos, revisión, avisos y emails', async () => {
    const html = await text('/');
    assert.match(html, /<a class="card" href="\/products"><h2>Productos<\/h2><p>2 productos<\/p>/);
    assert.match(html, /<a class="card" href="\/orders"><h2>Pedidos<\/h2><p>0 pedidos<\/p>/);
    for (const path of ['/review', '/notifications', '/emails']) assert.ok(html.includes(`<a class="card" href="${path}">`), path);
    assert.ok(!html.includes('Próximamente'));
  });
  test('No cuenta los archivados', async () => {
    sql("UPDATE products SET archived_at = datetime('now') WHERE id = 'guia-de-definicion'");
    assert.match(await text('/'), /<p>1 producto<\/p>/);
  });
});

describe('Listado de productos', () => {
  test('Muestra portada, nombre, categoría, precio y estado', async () => {
    sql("UPDATE products SET price_cents = 1250000, image = '/media/covers/123e4567-e89b-42d3-a456-426614174000.webp' WHERE id = 'guia-de-definicion'");
    const html = await text('/products');
    assert.ok(html.includes('Guía de definición'));
    assert.ok(html.includes('Guías'));
    assert.match(html, /\$\s*12\.500,00/);
    assert.ok(html.includes('Sin precio'));
    assert.ok(html.includes('<img src="/media/covers/123e4567-e89b-42d3-a456-426614174000.webp" alt="">'));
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
  test('Un archivado figura como archivado, sea cual sea su status', async () => {
    for (const status of ['draft', 'unpublished', 'published']) {
      sql(`UPDATE products SET archived_at = datetime('now'), status = '${status}' WHERE id = 'guia-de-definicion'`);
      for (const filter of ['', '?estado=draft', '?estado=unpublished', '?estado=published']) {
        assert.ok(!(await text(`/products${filter}`)).includes('Guía de definición'), `${status} ${filter}`);
      }
      assert.ok((await text('/products?estado=archived')).includes('Guía de definición'), status);
      assert.match(await text('/'), /<p>1 producto<\/p>/, status);
    }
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
  test('Cada nombre lleva a su edición y hay acceso a crear', async () => {
    const html = await text('/products');
    assert.ok(html.includes(`<a href="/products/${SEEDED}">Guía de definición</a>`));
    assert.ok(html.includes('href="/products/new"'));
  });
});

describe('Precio y dirección', () => {
  test('Convierte a centavos los formatos admitidos', () => {
    for (const [input, cents] of [['12500', 1250000], ['12500,5', 1250050], ['12.500,50', 1250050], ['1.000.000', 100000000], ['0,01', 1]]) {
      assert.equal(parsePrice(input), cents, input);
    }
  });
  test('Un precio vacío queda sin precio', () => assert.equal(parsePrice(''), null));
  test('Rechaza precios ambiguos, negativos, en cero o sin sentido', () => {
    for (const input of ['12.50', '12,500', '1.5', '-100', '0', '0,00', 'abc', '1e5', '1 000', '$100', '1234567890']) {
      assert.equal(parsePrice(input), undefined, input);
    }
  });
  test('Arma la dirección sin acentos ni símbolos', () => {
    assert.equal(slugify('  Guía de Ñandú: fuerza! '), 'guia-de-nandu-fuerza');
    assert.equal(slugify('!!!'), '');
    assert.ok(slugify('a '.repeat(100)).length <= 80);
    assert.ok(!slugify('a '.repeat(100)).endsWith('-'));
  });
});
