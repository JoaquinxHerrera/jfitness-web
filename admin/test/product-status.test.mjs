// Pruebas de productos, parte 3: lo que falta para publicar, y publicar, despublicar, archivar y
// restaurar. Contra un Worker real (ver products-setup.mjs).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { missingForPublish } from '../src/products.ts';
import { SEEDED, page, post, product, rows, setupProducts, sql, text } from './products-setup.mjs';

setupProducts({ suite: 'productos-estados', port: 48775, inspectorPort: 48776 });

const CONFLICT = 'Esa acción no corresponde al estado actual del producto.';
const COMPLETE = "description = 'Lista para vender', price_cents = 100, image = '/media/covers/123e4567-e89b-42d3-a456-426614174000.webp'";
const FILE = `INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES ('f1', '${SEEDED}', 1, 'products/${SEEDED}/v1.pdf', 'guia.pdf', 1000, 1)`;

const set = (fields) => sql(`UPDATE products SET ${fields} WHERE id = '${SEEDED}'`);
const audits = (action) => rows(`SELECT COUNT(*) AS total FROM admin_audit_log WHERE action = '${action}' AND detail = '${SEEDED}'`)[0].total;
const act = (action, fields = {}, headers) => post(`/products/${SEEDED}/${action}`, action === 'archive' ? { confirm: 'si', ...fields } : fields, headers);

describe('Requisitos para publicar', () => {
  const complete = { name: 'Guía', description: 'Lista', image: '/media/covers/123e4567-e89b-42d3-a456-426614174000.webp', price_cents: 100 };

  test('Con nombre, descripción, portada, precio y PDF no falta ningún dato', () => {
    assert.deepEqual(missingForPublish(complete, true), []);
  });
  test('Informa cada dato que falta, y un precio en cero cuenta como faltante', () => {
    for (const [change, label] of [[{ name: '' }, 'Nombre'], [{ description: null }, 'Descripción'], [{ image: null }, 'Portada'], [{ price_cents: null }, 'Precio mayor a cero'], [{ price_cents: 0 }, 'Precio mayor a cero']]) {
      assert.deepEqual(missingForPublish({ ...complete, ...change }, true), [label], label);
    }
    assert.deepEqual(missingForPublish(complete, false), ['PDF actual']);
  });
});

describe('Publicar', () => {
  test('Un borrador incompleto no se publica y la respuesta dice qué falta', async () => {
    const response = await act('publish');
    assert.equal(response.status, 422);
    assert.ok((await response.text()).includes('Para publicar falta: Descripción, Portada, Precio mayor a cero, PDF actual.'));
    assert.equal(product(SEEDED).status, 'draft');
  });
  test('Un borrador con todos los datos se publica y queda registrado', async () => {
    sql(`UPDATE products SET ${COMPLETE} WHERE id = '${SEEDED}'; ${FILE}`);
    const response = await act('publish');
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/products/${SEEDED}?hecho=publicado`);
    assert.equal(product(SEEDED).status, 'published');
    assert.equal(audits('producto_publicado'), 1);
    const html = await text(`/products/${SEEDED}?hecho=publicado`);
    assert.ok(html.includes('Producto publicado. Ya se ve en la tienda.'));
    assert.ok(html.includes('Despublicar'));
  });
  test('Un despublicado completo se vuelve a publicar', async () => {
    sql(`UPDATE products SET status = 'unpublished', ${COMPLETE} WHERE id = '${SEEDED}'; ${FILE}`);
    const response = await act('publish');
    assert.equal(response.status, 303);
    assert.equal(product(SEEDED).status, 'published');
    assert.equal(audits('producto_publicado'), 1);
  });
  test('Un publicado o un archivado no se publican de nuevo', async () => {
    sql(`UPDATE products SET status = 'published', ${COMPLETE} WHERE id = '${SEEDED}'; ${FILE}`);
    const published = await act('publish');
    assert.equal(published.status, 409);
    assert.ok((await published.text()).includes(CONFLICT));
    set("status = 'unpublished', archived_at = datetime('now')");
    const archived = await act('publish');
    assert.equal(archived.status, 409);
    assert.ok((await archived.text()).includes(CONFLICT));
  });
  test('La edición muestra lo que falta y el botón Publicar desactivado', async () => {
    const html = await text(`/products/${SEEDED}`);
    assert.ok(html.includes('Para publicar falta:'));
    assert.ok(html.includes('<li>Portada</li>'));
    assert.ok(html.includes('<button type="submit" disabled>Publicar</button>'));
    sql(`UPDATE products SET ${COMPLETE} WHERE id = '${SEEDED}'; ${FILE}`);
    const ready = await text(`/products/${SEEDED}`);
    assert.ok(!ready.includes('Para publicar falta:'));
    assert.ok(ready.includes('<button type="submit">Publicar</button>'));
  });
});

describe('Despublicar', () => {
  test('Un publicado pasa a despublicado y queda registrado', async () => {
    set(`status = 'published', ${COMPLETE}`);
    const response = await act('unpublish');
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/products/${SEEDED}?hecho=despublicado`);
    assert.equal(product(SEEDED).status, 'unpublished');
    assert.equal(audits('producto_despublicado'), 1);
    assert.ok((await text(response.headers.get('location'))).includes('Producto despublicado.'));
  });
  test('Fuera de publicado no cambia nada ni deja registro', async () => {
    const draft = await act('unpublish');
    assert.equal(draft.status, 409);
    assert.ok((await draft.text()).includes(CONFLICT));
    assert.equal(product(SEEDED).status, 'draft');
    set("status = 'published', archived_at = datetime('now')");
    assert.equal((await act('unpublish')).status, 409);
    assert.equal(product(SEEDED).status, 'published');
    assert.equal(audits('producto_despublicado'), 0);
  });
});

describe('Archivar', () => {
  test('Pide confirmación antes de archivar', async () => {
    assert.ok((await text(`/products/${SEEDED}`)).includes(`href="/products/${SEEDED}/archive"`));
    const confirm = await text(`/products/${SEEDED}/archive`);
    assert.ok(confirm.includes('<h1>Archivar producto</h1>'));
    assert.ok(confirm.includes(`action="/products/${SEEDED}/archive"`));
    assert.ok(confirm.includes('name="confirm" value="si"'));
    const unconfirmed = await post(`/products/${SEEDED}/archive`, {});
    assert.equal(unconfirmed.status, 422);
    assert.ok((await unconfirmed.text()).includes('<h1>Archivar producto</h1>'));
    assert.equal(product(SEEDED).archived_at, null);
    assert.equal(audits('producto_archivado'), 0);
  });
  test('Archivar un publicado lo despublica y queda registrado', async () => {
    set(`status = 'published', ${COMPLETE}`);
    const response = await act('archive');
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/products/${SEEDED}?hecho=archivado`);
    const archived = product(SEEDED);
    assert.notEqual(archived.archived_at, null);
    assert.equal(archived.status, 'unpublished');
    assert.equal(audits('producto_archivado'), 1);
    assert.ok((await text(response.headers.get('location'))).includes('Producto archivado.'));
  });
  test('Archivar un borrador lo deja en borrador', async () => {
    assert.equal((await act('archive')).status, 303);
    const archived = product(SEEDED);
    assert.notEqual(archived.archived_at, null);
    assert.equal(archived.status, 'draft');
  });
  test('Un archivado no se vuelve a archivar y conserva sus PDFs', async () => {
    sql(FILE);
    assert.equal((await act('archive')).status, 303);
    const again = await act('archive');
    assert.equal(again.status, 409);
    assert.ok((await again.text()).includes(CONFLICT));
    assert.equal(audits('producto_archivado'), 1);
    assert.equal(rows(`SELECT COUNT(*) AS total FROM product_files WHERE product_id = '${SEEDED}'`)[0].total, 1);
    const confirm = await page(`/products/${SEEDED}/archive`);
    assert.equal(confirm.status, 303);
    assert.equal(confirm.headers.get('location'), `/products/${SEEDED}`);
  });
});

describe('Restaurar', () => {
  test('Restaurar no publica y queda registrado', async () => {
    set(`status = 'published', ${COMPLETE}`);
    await act('archive');
    const response = await act('restore');
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/products/${SEEDED}?hecho=restaurado`);
    const restored = product(SEEDED);
    assert.equal(restored.archived_at, null);
    assert.equal(restored.status, 'unpublished');
    assert.equal(audits('producto_restaurado'), 1);
    assert.ok((await text(response.headers.get('location'))).includes('Producto restaurado.'));
  });
  test('Un producto activo no se restaura', async () => {
    const response = await act('restore');
    assert.equal(response.status, 409);
    assert.ok((await response.text()).includes(CONFLICT));
    assert.equal(audits('producto_restaurado'), 0);
  });
  test('Un archivado que figure como publicado vuelve despublicado', async () => {
    set("status = 'published', archived_at = datetime('now')");
    assert.equal((await act('restore')).status, 303);
    const restored = product(SEEDED);
    assert.equal(restored.archived_at, null);
    assert.equal(restored.status, 'unpublished');
  });
});
