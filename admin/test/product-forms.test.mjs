// Pruebas de productos, parte 2: crear, editar, escape de HTML y protección de los formularios.
// Contra un Worker real, con datos y secretos de prueba aislados (ver products-setup.mjs).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BASE, SEEDED, VALID, cookie, csrf, page, post, product, req, rows, seededForm, setupProducts, sql, text } from './products-setup.mjs';

setupProducts({ suite: 'productos-formularios', port: 48773, inspectorPort: 48774 });

describe('Crear producto', () => {
  test('El formulario ofrece las categorías y no muestra datos previos', async () => {
    const html = await text('/products/new');
    assert.ok(html.includes('<option value="guias">Guías</option>'));
    assert.ok(html.includes('action="/products"'));
    assert.ok(html.includes('name="csrf"'));
  });
  test('Crea un borrador, redirige a su edición y lo registra', async () => {
    const response = await post('/products', { ...VALID, featured: 'on' });
    assert.equal(response.status, 303);
    const [, id] = response.headers.get('location').match(/^\/products\/([0-9a-f-]{36})\?guardado=1$/);
    const created = product(id);
    assert.equal(created.name, 'Guía de fuerza');
    assert.equal(created.slug, 'guia-de-fuerza');
    assert.equal(created.description, 'Rutina completa');
    assert.equal(created.price_cents, 1250050);
    assert.equal(created.currency, 'ARS');
    assert.equal(created.category_id, 'guias');
    assert.equal(created.featured, 1);
    assert.equal(created.status, 'draft');
    assert.equal(created.image, null);
    assert.equal(rows(`SELECT COUNT(*) AS total FROM admin_audit_log WHERE action = 'producto_creado' AND detail = '${id}'`)[0].total, 1);
    assert.ok((await text(`/products/${id}?guardado=1`)).includes('Cambios guardados.'));
  });
  test('Sin precio ni descripción queda como borrador incompleto', async () => {
    const response = await post('/products', { ...VALID, price: '', description: '' });
    const created = product(response.headers.get('location').split('/')[2].split('?')[0]);
    assert.equal(created.price_cents, null);
    assert.equal(created.description, null);
  });
  test('Un estado enviado a mano no publica el producto', async () => {
    const response = await post('/products', { ...VALID, status: 'published', image: '/media/x.webp', currency: 'USD' });
    const created = product(response.headers.get('location').split('/')[2].split('?')[0]);
    assert.equal(created.status, 'draft');
    assert.equal(created.image, null);
    assert.equal(created.currency, 'ARS');
  });
  test('Datos inválidos no crean nada y conservan lo escrito, como texto', async () => {
    const before = rows('SELECT COUNT(*) AS total FROM products')[0].total;
    const response = await post('/products', { ...VALID, name: '"><script>alert(1)</script>', price: '12.50', category_id: 'no-existe' });
    assert.equal(response.status, 422);
    const html = await response.text();
    assert.ok(html.includes('El precio debe ser mayor a cero'));
    assert.ok(html.includes('Elegí una categoría.'));
    assert.ok(html.includes('value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"'));
    assert.ok(!html.includes('<script>alert'));
    assert.equal(rows('SELECT COUNT(*) AS total FROM products')[0].total, before);
  });
  test('Exige nombre, y una dirección válida y libre', async () => {
    assert.ok((await (await post('/products', { ...VALID, name: '   ' })).text()).includes('Escribí un nombre.'));
    assert.ok((await (await post('/products', { ...VALID, name: '!!!' })).text()).includes('La dirección solo admite'));
    assert.ok((await (await post('/products', { ...VALID, slug: 'Con Espacios' })).text()).includes('La dirección solo admite'));
    assert.ok((await (await post('/products', { ...VALID, slug: SEEDED })).text()).includes('Ya existe un producto con esa dirección.'));
  });
  test('Respeta los largos máximos', async () => {
    const response = await post('/products', { ...VALID, name: 'x'.repeat(121) });
    assert.equal(response.status, 422);
    assert.equal((await post('/products', { ...VALID, description: 'x'.repeat(5001) })).status, 422);
  });
});

describe('Editar producto', () => {
  test('El formulario trae los datos guardados', async () => {
    sql(`UPDATE products SET price_cents = 1250050, featured = 1 WHERE id = '${SEEDED}'`);
    const html = await text(`/products/${SEEDED}`);
    assert.ok(html.includes('value="Guía de definición"'));
    assert.ok(html.includes('value="12500,50"'));
    assert.ok(html.includes('<option value="guias" selected>'));
    assert.ok(html.includes('name="featured" checked'));
    assert.ok(html.includes(`action="/products/${SEEDED}"`));
  });
  test('Guarda los cambios y los registra', async () => {
    const response = await post(`/products/${SEEDED}`, seededForm);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/products/${SEEDED}?guardado=1`);
    const edited = product(SEEDED);
    assert.equal(edited.name, 'Guía editada');
    assert.equal(edited.price_cents, 1250050);
    assert.equal(edited.featured, 0);
    assert.equal(rows(`SELECT COUNT(*) AS total FROM admin_audit_log WHERE action = 'producto_editado' AND detail = '${SEEDED}'`)[0].total, 1);
  });
  test('Editar no cambia estado, portada, moneda ni archivado', async () => {
    // Un archivado ya no se puede editar: acá se comprueba que el formulario no lo archiva
    sql(`UPDATE products SET status = 'unpublished', image = '/media/products/x/a.webp' WHERE id = '${SEEDED}'`);
    await post(`/products/${SEEDED}`, { ...seededForm, status: 'published', image: '/otra.webp', currency: 'USD', archived_at: '2026-01-01 00:00:00' });
    const edited = product(SEEDED);
    assert.equal(edited.name, 'Guía editada');
    assert.equal(edited.status, 'unpublished');
    assert.equal(edited.image, '/media/products/x/a.webp');
    assert.equal(edited.currency, 'ARS');
    assert.equal(edited.archived_at, null);
  });
  test('Guardar sin cambiar la dirección no choca consigo mismo', async () => {
    assert.equal((await post(`/products/${SEEDED}`, seededForm)).status, 303);
  });
  test('La dirección cambia en borrador, pero no a una ocupada', async () => {
    assert.equal((await post(`/products/${SEEDED}`, { ...seededForm, slug: 'nueva' })).status, 303);
    assert.equal(product(SEEDED).slug, 'nueva');
    assert.equal((await post(`/products/${SEEDED}`, { ...seededForm, slug: 'recetas-proteicas' })).status, 422);
    assert.equal(product(SEEDED).slug, 'nueva');
  });
  test('En borrador, una dirección vacía se arma con el nombre', async () => {
    assert.equal((await post(`/products/${SEEDED}`, { ...seededForm, slug: '' })).status, 303);
    assert.equal(product(SEEDED).slug, 'guia-editada');
  });
  test('Fuera de borrador la dirección queda fija', async () => {
    sql(`UPDATE products SET status = 'unpublished' WHERE id = '${SEEDED}'`);
    assert.ok((await text(`/products/${SEEDED}`)).includes('readonly'));
    assert.equal((await post(`/products/${SEEDED}`, { ...seededForm, slug: 'otra' })).status, 303);
    assert.equal(product(SEEDED).slug, SEEDED);
  });
  test('Datos inválidos no cambian nada', async () => {
    const response = await post(`/products/${SEEDED}`, { ...seededForm, price: '0' });
    assert.equal(response.status, 422);
    assert.equal(product(SEEDED).name, 'Guía de definición');
  });
  test('Un producto inexistente responde 404 y no se crea', async () => {
    assert.equal((await page('/products/no-existe')).status, 404);
    assert.equal((await post('/products/no-existe', VALID)).status, 404);
    assert.equal(product('no-existe'), undefined);
  });
  test('Quitar el precio de un borrador lo deja sin precio', async () => {
    sql(`UPDATE products SET price_cents = 100 WHERE id = '${SEEDED}'`);
    await post(`/products/${SEEDED}`, { ...seededForm, price: '' });
    assert.equal(product(SEEDED).price_cents, null);
  });
});

describe('Escape de HTML', () => {
  const PAYLOAD = '"></textarea><script>alert(1)</script>';
  const ESCAPED = '&quot;&gt;&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt;';
  const assertEscaped = (html, where) => {
    assert.ok(!html.includes('<script>alert'), where);
    assert.ok(html.includes(ESCAPED), where);
  };
  const assertRejected = async (url, fields) => {
    const response = await post(url, fields);
    assert.equal(response.status, 422, url);
    assertEscaped(await response.text(), url);
  };

  test('La descripción se muestra como texto al crear y al editar', async () => {
    await assertRejected('/products', { ...VALID, description: PAYLOAD, price: 'x' });
    await assertRejected(`/products/${SEEDED}`, { ...seededForm, description: PAYLOAD, price: 'x' });
    sql(`UPDATE products SET description = '${PAYLOAD}' WHERE id = '${SEEDED}'`);
    assertEscaped(await text(`/products/${SEEDED}`), 'guardada');
  });
  test('El precio se muestra como texto al crear y al editar', async () => {
    await assertRejected('/products', { ...VALID, price: PAYLOAD });
    await assertRejected(`/products/${SEEDED}`, { ...seededForm, price: PAYLOAD });
  });
  test('La dirección se muestra como texto al crear y al editar', async () => {
    await assertRejected('/products', { ...VALID, slug: PAYLOAD });
    await assertRejected(`/products/${SEEDED}`, { ...seededForm, slug: PAYLOAD });
    sql(`UPDATE products SET slug = '${PAYLOAD}' WHERE id = '${SEEDED}'`);
    assertEscaped(await text(`/products/${SEEDED}`), 'guardada');
  });
  // Una imagen que no tiene la forma de una portada del panel no se muestra: el contenido no llega
  // al listado de ninguna forma, ni tal cual ni escapado
  test('El listado no expone descripción ni dirección, ni una portada inválida', async () => {
    sql(`UPDATE products SET description = '${PAYLOAD}', slug = '${PAYLOAD}', image = '/media/${PAYLOAD}' WHERE id = '${SEEDED}'`);
    const html = await text('/products');
    assert.ok(!html.includes('<script>alert'), 'listado');
    assert.ok(!html.includes(PAYLOAD), 'listado, tal cual');
    assert.ok(!html.includes(ESCAPED), 'listado, escapado');
    assert.ok(!html.includes('alert(1)'), 'listado, en cualquier forma');
    const row = html.split('<tr>').find((item) => item.includes(`href="/products/${SEEDED}"`));
    assert.ok(row, 'fila del producto');
    assert.ok(row.includes('<div class="cover">Sin portada</div>'), 'fila sin portada');
  });
});

describe('Protección de crear y editar', () => {
  const targets = ['/products', `/products/${SEEDED}`];

  test('Sin sesión no se ve ningún formulario', async () => {
    for (const url of ['/products/new', `/products/${SEEDED}`]) {
      const response = await req(url);
      assert.equal(response.status, 303, url);
      assert.equal(await response.text(), '', url);
    }
  });
  test('Sin sesión no se escribe', async () => {
    for (const url of targets) {
      assert.equal((await post(url, seededForm, { cookie: '' })).status, 401, url);
    }
    assert.equal(product(SEEDED).name, 'Guía de definición');
  });
  test('Sin token CSRF, o con uno falso, no se escribe', async () => {
    for (const url of targets) {
      for (const token of ['', 'a'.repeat(64)]) {
        assert.equal((await post(url, { ...seededForm, csrf: token })).status, 403, `${url} ${token}`);
      }
    }
    assert.equal(product(SEEDED).name, 'Guía de definición');
    assert.equal(rows('SELECT COUNT(*) AS total FROM products')[0].total, 2);
  });
  test('Desde otro origen no se escribe', async () => {
    for (const url of targets) {
      assert.equal((await post(url, seededForm, { origin: 'https://otro.example' })).status, 403, url);
    }
    assert.equal(product(SEEDED).name, 'Guía de definición');
  });
  test('Una descripción enorme se rechaza por tamaño', async () => {
    assert.equal((await post('/products', { ...VALID, description: 'x'.repeat(70 * 1024) })).status, 413);
  });
  test('Un archivo en un campo de texto no se guarda como texto', async () => {
    const body = new FormData();
    for (const [name, value] of Object.entries({ csrf, ...seededForm })) body.set(name, value);
    body.set('description', new Blob(['contenido']), 'a.txt');
    const response = await req(`/products/${SEEDED}`, { method: 'POST', headers: { origin: BASE, cookie }, body });
    assert.equal(response.status, 303);
    assert.equal(product(SEEDED).description, null);
  });
  test('Una dirección con comillas no puede inyectar en el identificador', async () => {
    assert.equal((await page(`/products/${encodeURIComponent("' OR '1'='1")}`)).status, 404);
  });
});
