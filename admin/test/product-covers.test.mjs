// Pruebas de productos, parte 5: portadas. Subir, reemplazar y quitar contra un Worker real (ver
// products-setup.mjs), con imágenes mínimas generadas acá. Las fallas del depósito y de la base están
// en media.test.mjs: un Worker real no deja provocarlas.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { BASE, SEEDED, cookie, csrf, post, req, rows, setupProducts, sql, text, wranglerCommand } from './products-setup.mjs';

setupProducts({ suite: 'productos-portadas', port: 48779, inspectorPort: 48780 });

// Una imagen PNG real de 1 x 1. Para JPEG y WebP alcanza con su cabecera: el panel no decodifica
const PNG =Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x1a, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(14)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const MB2 = 2 * 1024 * 1024;
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const COVER = /^\/media\/covers\/[0-9a-f-]{36}\.(jpg|png|webp)$/;

const ARCHIVED = 'Este producto está archivado. Restauralo para poder editarlo.';
const CONFLICT = 'Esa acción no corresponde al estado actual del producto.';
const PUBLISHED = 'Un producto publicado no puede quedar sin portada. Se puede reemplazar, no quitar.';
const NOT_IMAGE = 'La portada tiene que ser una imagen JPEG, PNG o WebP.';
const MISMATCH = 'El nombre o el tipo del archivo no coinciden con su contenido.';

const file = (bytes, name, type) => ({ bytes, name, type });
const png = () => file(PNG, 'portada.png', 'image/png');
// Un formulario con archivo, como lo envía el navegador. "cover" puede ser un archivo, un texto o faltar
function upload(cover, { id = SEEDED, token = csrf, headers = {} } = {}) {
  const form = new FormData();
  if (token !== null) form.set('csrf', token);
  if (typeof cover === 'string') form.set('cover', cover);
  else if (cover) form.set('cover', new Blob([cover.bytes], { type: cover.type }), cover.name);
  return req(`/products/${id}/cover`, { method: 'POST', headers: { origin: BASE, cookie, ...headers }, body: form });
}
const media = (image, headers = { cookie }) => req(image, { headers });
const remove = (id = SEEDED) => post(`/products/${id}/cover/remove`, {});
// Portada, estado y registros de portada de un producto, en una sola consulta: cada una cuesta más de un segundo
const stored = (id = SEEDED) => rows(`SELECT image, status,
  (SELECT COUNT(*) FROM admin_audit_log WHERE action = 'portada_subida' AND detail = '${id}') AS subidas,
  (SELECT COUNT(*) FROM admin_audit_log WHERE action = 'portada_quitada' AND detail = '${id}') AS quitadas
  FROM products WHERE id = '${id}'`)[0];
// Sube una portada como paso previo y devuelve la que muestra la edición
async function uploaded(cover = png(), id = SEEDED) {
  assert.equal((await upload(cover, { id })).status, 303);
  return (await text(`/products/${id}`)).match(/<img src="(\/media\/covers\/[^"]+)" alt="Portada actual">/)[1];
}

describe('Subir una portada', () => {
  test('Una imagen PNG queda como portada, se ve en el panel y queda registrada', async () => {
    const response = await upload(png());
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/products/${SEEDED}?hecho=portada`);
    const { image, subidas } = stored();
    assert.match(image, COVER);
    assert.ok(image.endsWith('.png'));
    assert.equal(subidas, 1);
    const served = await media(image);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
    const html = await text(response.headers.get('location'));
    assert.ok(html.includes('Portada guardada.'));
    assert.ok(html.includes(`<img src="${image}" alt="Portada actual">`));
    assert.ok(html.includes('Reemplazar portada'));
    assert.ok((await text('/products')).includes(`<img src="${image}" alt="">`));
  });

  test('JPEG, con extensión .jpg o .jpeg, y WebP también se aceptan, cada uno con su tipo', async () => {
    for (const [bytes, name, type, extension] of [[JPEG, 'foto.jpg', 'image/jpeg', 'jpg'], [JPEG, 'FOTO.JPEG', 'image/jpeg', 'jpg'], [WEBP, 'foto.webp', 'image/webp', 'webp']]) {
      const image = await uploaded(file(bytes, name, type));
      assert.ok(image.endsWith(`.${extension}`), name);
      const served = await media(image);
      assert.equal(served.headers.get('content-type'), type, name);
      assert.deepEqual(Buffer.from(await served.arrayBuffer()), bytes, name);
    }
    assert.match(stored().image, /\.webp$/);
  });

  test('SVG y otros formatos se rechazan, aunque digan ser PNG', async () => {
    for (const cover of [file(SVG, 'logo.svg', 'image/svg+xml'), file(SVG, 'logo.png', 'image/png'), file(GIF, 'anim.gif', 'image/gif'), file(Buffer.from('%PDF-1.4'), 'guia.pdf', 'application/pdf')]) {
      const response = await upload(cover);
      assert.equal(response.status, 422, cover.name);
      assert.ok((await response.text()).includes(NOT_IMAGE), cover.name);
    }
    assert.deepEqual([stored().image, stored().subidas], [null, 0]);
  });

  test('El nombre y el tipo declarado tienen que coincidir con el contenido', async () => {
    for (const cover of [file(PNG, 'a.jpg', 'image/jpeg'), file(PNG, 'a.png', 'image/jpeg'), file(PNG, 'a.png', ''), file(PNG, 'a.webp', 'image/png'), file(PNG, 'portada', 'image/png'), file(JPEG, 'a.png', 'image/png')]) {
      const response = await upload(cover);
      assert.equal(response.status, 422, `${cover.name} ${cover.type}`);
      assert.ok((await response.text()).includes(MISMATCH), `${cover.name} ${cover.type}`);
    }
    const { image, subidas } = stored();
    assert.deepEqual([image, subidas], [null, 0]);
  });

  test('Sin archivo, con un archivo vacío o con texto en lugar de archivo no cambia nada', async () => {
    for (const [cover, message] of [[null, 'Elegí una imagen para la portada.'], ['texto', 'Elegí una imagen para la portada.'], [file(Buffer.alloc(0), 'vacia.png', 'image/png'), 'El archivo está vacío.']]) {
      const response = await upload(cover);
      assert.equal(response.status, 422, message);
      assert.ok((await response.text()).includes(message), message);
    }
    assert.equal(stored().image, null);
  });

  test('Hasta 2 MB se acepta; más se rechaza, y un pedido mucho mayor ni se lee', async () => {
    const limit = Buffer.concat([PNG, Buffer.alloc(MB2 - PNG.length)]);
    const image = await uploaded(file(limit, 'grande.png', 'image/png'));
    const over = await upload(file(Buffer.concat([limit, Buffer.alloc(1)]), 'grande.png', 'image/png'));
    assert.equal(over.status, 422);
    assert.ok((await over.text()).includes('La portada admite hasta 2 MB.'));
    const huge = await upload(file(Buffer.concat([limit, Buffer.alloc(MB2 / 2)]), 'enorme.png', 'image/png'));
    assert.equal(huge.status, 413);
    const after = stored();
    assert.deepEqual([after.image, after.subidas], [image, 1]);
  });
});

describe('Reemplazar y quitar', () => {
  test('Reemplazar deja la nueva y borra la anterior', async () => {
    const first = await uploaded();
    const second = await uploaded(file(WEBP, 'nueva.webp', 'image/webp'));
    assert.notEqual(second, first);
    assert.ok(second.endsWith('.webp'));
    assert.equal((await media(first)).status, 404);
    assert.equal((await media(second)).status, 200);
    const after = stored();
    assert.deepEqual([after.image, after.subidas], [second, 2]);
  });

  test('Una imagen anterior de /img/ no cuenta para publicar y se reemplaza subiendo una nueva', async () => {
    const id = 'recetas-proteicas';
    sql(`UPDATE products SET description = 'Lista', price_cents = 100 WHERE id = '${id}'; INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES ('f1', '${id}', 1, 'products/${id}/v1.pdf', 'recetas.pdf', 1000, 1)`);
    const before = await text(`/products/${id}`);
    assert.ok(before.includes('<li>Portada</li>'));
    assert.ok(before.includes('La portada anterior no se subió desde el panel y no cuenta para publicar: subila de nuevo.'));
    const publish = await post(`/products/${id}/publish`, {});
    assert.equal(publish.status, 422);
    assert.ok((await publish.text()).includes('Para publicar falta: Portada.'));
    const image = await uploaded(png(), id);
    assert.ok(!(await text(`/products/${id}`)).includes('<li>Portada</li>'));
    assert.equal(stored(id).image, image);
  });

  test('Quitar la portada de un borrador la borra y queda registrado', async () => {
    const image = await uploaded();
    const response = await remove();
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/products/${SEEDED}?hecho=portada-quitada`);
    assert.equal((await media(image)).status, 404);
    const html = await text(response.headers.get('location'));
    assert.ok(html.includes('Portada quitada.'));
    assert.ok(html.includes('Subir portada'));
    const after = stored();
    assert.deepEqual([after.image, after.quitadas], [null, 1]);
  });

  test('Un publicado puede reemplazar su portada pero no quedarse sin ella', async () => {
    const first = await uploaded();
    sql(`UPDATE products SET status = 'published', description = 'Lista', price_cents = 100 WHERE id = '${SEEDED}'`);
    const html = await text(`/products/${SEEDED}`);
    assert.ok(!html.includes('Quitar portada'));
    assert.ok(html.includes('Un producto publicado no puede quedar sin portada: se puede reemplazar, no quitar.'));
    const removed = await remove();
    assert.equal(removed.status, 409);
    assert.ok((await removed.text()).includes(PUBLISHED));
    assert.equal((await media(first)).status, 200);
    const second = await uploaded(file(JPEG, 'nueva.jpg', 'image/jpeg'));
    assert.notEqual(second, first);
    const after = stored();
    assert.deepEqual([after.image, after.status, after.quitadas], [second, 'published', 0]);
  });

  test('Un archivado no cambia ni quita su portada', async () => {
    const image = await uploaded();
    sql(`UPDATE products SET archived_at = datetime('now') WHERE id = '${SEEDED}'`);
    const replaced = await upload(file(WEBP, 'nueva.webp', 'image/webp'));
    assert.equal(replaced.status, 409);
    assert.ok((await replaced.text()).includes(ARCHIVED));
    const removed = await remove();
    assert.equal(removed.status, 409);
    assert.ok((await removed.text()).includes(ARCHIVED));
    assert.equal((await media(image)).status, 200);
    const html = await text(`/products/${SEEDED}`);
    assert.ok(!html.includes('enctype="multipart/form-data"'));
    assert.ok(html.includes('Restauralo para cambiar la portada.'));
    const after = stored();
    assert.deepEqual([after.image, after.subidas, after.quitadas], [image, 1, 0]);
  });

  test('Quitar cuando no hay portada no cambia nada', async () => {
    const response = await remove();
    assert.equal(response.status, 409);
    assert.ok((await response.text()).includes(CONFLICT));
    assert.equal(stored().quitadas, 0);
  });
});

describe('Protección', () => {
  test('Sin sesión no se sube, no se quita ni se ve una portada', async () => {
    const image = await uploaded();
    const anonymous = await upload(file(WEBP, 'nueva.webp', 'image/webp'), { headers: { cookie: '' } });
    assert.equal(anonymous.status, 401);
    const removed = await req(`/products/${SEEDED}/cover/remove`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE }, body: new URLSearchParams({ csrf }) });
    assert.equal(removed.status, 401);
    const served = await media(image, {});
    assert.equal(served.status, 303);
    assert.equal(served.headers.get('location'), '/login');
    assert.equal(stored().image, image);
  });

  test('Sin token CSRF, con uno falso o desde otro origen no cambia nada', async () => {
    assert.equal((await upload(png(), { token: null })).status, 403);
    assert.equal((await upload(png(), { token: 'f'.repeat(64) })).status, 403);
    assert.equal((await upload(png(), { headers: { origin: 'http://127.0.0.1:1' } })).status, 403);
    const { image, subidas } = stored();
    assert.deepEqual([image, subidas], [null, 0]);
  });

  test('Un producto inexistente da 404', async () => {
    assert.equal((await upload(png(), { id: 'no-existe' })).status, 404);
    assert.equal((await remove('no-existe')).status, 404);
  });

  test('Solo se sirven nombres con la forma que genera el panel, con el tipo de su extensión', async () => {
    // Objetos puestos a mano en el depósito de esta corrida, con nombres que el panel nunca genera
    // En KV (MEDIA), con el tipo guardado como metadato del objeto
    const put = (key, body, type) => {
      const file = path.join(mkdtempSync(path.join(tmpdir(), 'jf-kv-')), 'valor');
      writeFileSync(file, body);
      return wranglerCommand('kv', 'key', 'put', key, '--binding', 'MEDIA', '--preview', '--path', file, '--metadata', JSON.stringify({ contentType: type }));
    };
    put('covers/planted.svg', SVG, 'image/svg+xml');
    put(`covers/${UUID}.PNG`, PNG, 'image/png');
    put(`covers/${UUID}.png`, Buffer.from('<script>alert(1)</script>'), 'text/html');
    for (const path of ['/media/covers/planted.svg', `/media/covers/${UUID}.PNG`, `/media/covers/${UUID}`, '/media/covers/..%2Fcovers%2Fplanted.svg', '/media/covers/x.png', `/media/otro/${UUID}.png`, '/media/covers/223e4567-e89b-42d3-a456-426614174000.png']) {
      assert.equal((await media(path)).status, 404, path);
    }
    // El tipo sale de la extensión del nombre, nunca de lo guardado con el objeto
    const served = await media(`/media/covers/${UUID}.png`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  });
});
