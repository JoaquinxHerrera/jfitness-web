// Pruebas de productos, parte 4: reglas de edición según el estado, atomicidad, protección de las
// acciones y lo que la tienda muestra. Contra un Worker real (ver products-setup.mjs).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { publishedProducts, featuredProducts, hasCatalog } from '../../src/lib/catalog.ts';
import { loadSiteData } from '../../src/lib/db.ts';
import { SEEDED, page, post, product, req, rows, seededForm, setupProducts, sql, sqlScript, text } from './products-setup.mjs';

setupProducts({ suite: 'productos-reglas', port: 48777, inspectorPort: 48778 });

const ARCHIVED = 'Este producto está archivado. Restauralo para poder editarlo.';
const CONFLICT = 'Esa acción no corresponde al estado actual del producto.';
const COMPLETE = "description = 'Lista para vender', price_cents = 100, image = '/media/covers/123e4567-e89b-42d3-a456-426614174000.webp'";
const FILE = `INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES ('f1', '${SEEDED}', 1, 'products/${SEEDED}/v1.pdf', 'guia.pdf', 1000, 1)`;
const ACTIONS = ['publish', 'unpublish', 'archive', 'restore'];

const set = (fields) => sql(`UPDATE products SET ${fields} WHERE id = '${SEEDED}'`);
const audits = (action) => rows(`SELECT COUNT(*) AS total FROM admin_audit_log WHERE action = '${action}' AND detail = '${SEEDED}'`)[0].total;
const act = (action, fields = {}, headers) => post(`/products/${SEEDED}/${action}`, action === 'archive' ? { confirm: 'si', ...fields } : fields, headers);

describe('Reglas de edición según el estado', () => {
  test('A un publicado no se le puede quitar el precio', async () => {
    set(`status = 'published', ${COMPLETE}`);
    const response = await post(`/products/${SEEDED}`, { ...seededForm, description: 'Lista para vender', price: '' });
    assert.equal(response.status, 422);
    assert.ok((await response.text()).includes('Un producto publicado necesita precio.'));
    assert.equal(product(SEEDED).price_cents, 100);
  });
  test('A un publicado no se le puede quitar la descripción', async () => {
    set(`status = 'published', ${COMPLETE}`);
    const response = await post(`/products/${SEEDED}`, { ...seededForm, description: '', price: '1' });
    assert.equal(response.status, 422);
    assert.ok((await response.text()).includes('Un producto publicado necesita descripción.'));
    assert.equal(product(SEEDED).description, 'Lista para vender');
  });
  test('Un publicado con precio y descripción se edita normalmente', async () => {
    set(`status = 'published', ${COMPLETE}`);
    assert.equal((await post(`/products/${SEEDED}`, { ...seededForm, description: 'Nueva', price: '200' })).status, 303);
    const edited = product(SEEDED);
    assert.equal(edited.name, 'Guía editada');
    assert.equal(edited.description, 'Nueva');
    assert.equal(edited.price_cents, 20000);
    assert.equal(edited.status, 'published');
  });
  test('Un archivado se muestra solo para lectura, con la opción de restaurar', async () => {
    set("archived_at = datetime('now')");
    const html = await text(`/products/${SEEDED}`);
    assert.ok(html.includes('<fieldset disabled>'));
    assert.ok(!html.includes('Guardar cambios'));
    assert.ok(html.includes('Este producto está archivado'));
    assert.ok(html.includes(`action="/products/${SEEDED}/restore"`));
  });
  test('Un archivado no se puede editar', async () => {
    set("archived_at = datetime('now')");
    const response = await post(`/products/${SEEDED}`, seededForm);
    assert.equal(response.status, 409);
    assert.ok((await response.text()).includes(ARCHIVED));
    assert.equal(product(SEEDED).name, 'Guía de definición');
    assert.equal(audits('producto_editado'), 0);
  });
  test('Un archivado no se edita ni se publica, sea cual sea su status', async () => {
    sql(FILE);
    for (const status of ['draft', 'unpublished', 'published']) {
      set(`status = '${status}', ${COMPLETE}, archived_at = datetime('now')`);
      assert.ok((await text(`/products/${SEEDED}`)).includes('<fieldset disabled>'), status);
      const edit = await post(`/products/${SEEDED}`, seededForm);
      assert.equal(edit.status, 409, status);
      assert.ok((await edit.text()).includes(ARCHIVED), status);
      const publish = await act('publish');
      assert.equal(publish.status, 409, status);
      assert.ok((await publish.text()).includes(CONFLICT), status);
      const current = product(SEEDED);
      assert.equal(current.name, 'Guía de definición', status);
      assert.equal(current.status, status);
      assert.notEqual(current.archived_at, null, status);
    }
    assert.equal(audits('producto_editado'), 0);
  });
  test('Un borrador archivado y restaurado vuelve a editarse como borrador', async () => {
    assert.equal((await act('archive')).status, 303);
    assert.equal((await act('restore')).status, 303);
    const html = await text(`/products/${SEEDED}`);
    assert.ok(!html.includes('<fieldset disabled>'));
    assert.ok(html.includes('Guardar cambios'));
    assert.ok(html.includes('<span class="state draft">Borrador</span>'));
    assert.ok(html.includes(`<input name="slug" value="${SEEDED}" maxlength="80">`));
    assert.equal((await post(`/products/${SEEDED}`, { ...seededForm, slug: 'guia-renombrada' })).status, 303);
    const edited = product(SEEDED);
    assert.equal(edited.name, 'Guía editada');
    assert.equal(edited.slug, 'guia-renombrada');
    assert.equal(edited.status, 'draft');
    assert.equal(edited.archived_at, null);
    assert.equal(audits('producto_editado'), 1);
  });
});

describe('Atomicidad y repetición', () => {
  test('Una acción repetida a la vez se aplica una sola vez', async () => {
    set(`status = 'published', ${COMPLETE}`);
    const statuses = (await Promise.all([act('unpublish'), act('unpublish')])).map((response) => response.status).sort();
    assert.deepEqual(statuses, [303, 409]);
    assert.equal(audits('producto_despublicado'), 1);
  });
  test('Si el registro falla, el cambio de estado no se aplica', async () => {
    set(`status = 'published', ${COMPLETE}`);
    sqlScript("CREATE TRIGGER audit_falla BEFORE INSERT ON admin_audit_log WHEN NEW.action = 'producto_despublicado' BEGIN SELECT RAISE(ABORT, 'registro rechazado'); END;");
    try {
      assert.equal((await act('unpublish')).status, 500);
      assert.equal(product(SEEDED).status, 'published');
      assert.equal(audits('producto_despublicado'), 0);
    } finally {
      sql('DROP TRIGGER IF EXISTS audit_falla');
    }
  });
});

describe('Protección de las acciones', () => {
  const unchanged = () => {
    const current = product(SEEDED);
    assert.equal(current.status, 'published');
    assert.equal(current.archived_at, null);
  };

  test('Sin sesión no se ejecuta ninguna acción ni se ve la confirmación', async () => {
    set(`status = 'published', ${COMPLETE}`);
    for (const action of ACTIONS) assert.equal((await act(action, {}, { cookie: '' })).status, 401, action);
    const confirm = await req(`/products/${SEEDED}/archive`);
    assert.equal(confirm.status, 303);
    assert.equal(confirm.headers.get('location'), '/login');
    unchanged();
  });
  test('Sin token CSRF, o con uno falso, no se ejecuta ninguna acción', async () => {
    set(`status = 'published', ${COMPLETE}`);
    for (const action of ACTIONS) {
      for (const token of ['', 'a'.repeat(64)]) assert.equal((await act(action, { csrf: token })).status, 403, `${action} ${token}`);
    }
    unchanged();
  });
  test('Desde otro origen no se ejecuta ninguna acción', async () => {
    set(`status = 'published', ${COMPLETE}`);
    for (const action of ACTIONS) assert.equal((await act(action, {}, { origin: 'https://otro.example' })).status, 403, action);
    unchanged();
  });
  test('Un producto inexistente responde 404', async () => {
    for (const action of ACTIONS) assert.equal((await post(`/products/no-existe/${action}`, { confirm: 'si' })).status, 404, action);
    assert.equal((await page('/products/no-existe/archive')).status, 404);
  });
});

describe('Escape de HTML', () => {
  test('El nombre se muestra como texto en la confirmación y en la vista de solo lectura', async () => {
    const PAYLOAD = '"></textarea><script>alert(1)</script>';
    const ESCAPED = '&quot;&gt;&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt;';
    const assertEscaped = (html, where) => {
      assert.ok(!html.includes('<script>alert'), where);
      assert.ok(html.includes(ESCAPED), where);
    };
    set(`name = '${PAYLOAD}'`);
    assertEscaped(await text(`/products/${SEEDED}/archive`), 'confirmación');
    set("archived_at = datetime('now')");
    assertEscaped(await text(`/products/${SEEDED}`), 'solo lectura');
  });
});

describe('Tienda pública', () => {
  // La consulta real de la tienda, contra la base de prueba
  const d1 = {
    prepare: (query) => ({ query }),
    batch: async (statements) => statements.map(({ query }) => ({ results: rows(query) })),
  };
  const sellable = `status = 'published', ${COMPLETE}, featured = 1`;
  const shown = (site) => [site.products, publishedProducts(site), featuredProducts(site)].map((list) => list.some((item) => item.id === SEEDED));

  test('Un archivado nunca aparece en la tienda, aunque figure como publicado', async () => {
    set(`${sellable}, archived_at = datetime('now')`);
    const site = await loadSiteData(d1);
    assert.deepEqual(shown(site), [false, false, false]);
    assert.equal(hasCatalog(site), false);
  });
  test('El mismo producto sin archivar sí aparece en la tienda', async () => {
    set(sellable);
    const site = await loadSiteData(d1);
    assert.deepEqual(shown(site), [true, true, true]);
    assert.equal(hasCatalog(site), true);
  });
  test('Un borrador archivado y restaurado sigue fuera de la tienda', async () => {
    set(`${COMPLETE}, featured = 1`);
    sql(FILE);
    assert.equal((await act('archive')).status, 303);
    assert.equal((await act('restore')).status, 303);
    const restored = product(SEEDED);
    assert.equal(restored.status, 'draft');
    assert.equal(restored.archived_at, null);
    const site = await loadSiteData(d1);
    assert.deepEqual(shown(site).slice(1), [false, false]);
    assert.equal(hasCatalog(site), false);
  });
  // Promo de lanzamiento (src/lib/promo.ts) con la fecha fija: no depende del día en que corre la prueba
  const priced = async (now) => (await loadSiteData(d1, new Date(now))).products.find((item) => item.id === SEEDED);
  test('El 1/12 se cobra el 20% menos en ARS y USD, con el normal tachado y el texto de la promo', async () => {
    set(`${sellable}, price_cents = 1299000, price_usd_cents = 900`);
    const item = await priced('2026-12-01T12:00:00-03:00');
    assert.deepEqual([item.price, item.priceUsd, item.comparePrice, item.promoLabel], [10392, 7.2, 12990, 'Precio de lanzamiento hasta el 31/12']);
    assert.equal((await priced('2026-12-31T23:59:59-03:00')).price, 10392);
  });
  test('Desde el 1/1 a las 00:00 de Argentina vuelve el precio normal, sin tachado ni texto', async () => {
    set(`${sellable}, price_cents = 1299000, price_usd_cents = 900`);
    const item = await priced('2027-01-01T00:00:00-03:00');
    assert.deepEqual([item.price, item.priceUsd, item.comparePrice, item.promoLabel], [12990, 9, null, null]);
  });
});
