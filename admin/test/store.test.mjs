// Pruebas de la tienda: catálogo, ficha de producto y portadas públicas. Compila la tienda en la
// carpeta de esta corrida y la levanta con Wrangler sobre datos de prueba propios: no usa dist/ ni la
// base local de trabajo. Publicar desde el panel se prueba en product-status.test.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createHarness, root } from './harness.mjs';
import { buildStore, DURING_PROMO } from './store-build.mjs';

const PORT = 48783;
const BASE = `http://127.0.0.1:${PORT}`;
const SEEDED = 'guia-de-definicion';
const COVER = '123e4567-e89b-42d3-a456-426614174000.png';
const OLD_COVER = '223e4567-e89b-42d3-a456-426614174000.png';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n%privado\n%%EOF\n');
const PDF_KEY = 'products/323e4567-e89b-42d3-a456-426614174000.pdf';
const SELLABLE = `status = 'published', description = 'Rutina completa', price_cents = 1250050, image = '/media/covers/${COVER}', featured = 1`;

const harness = createHarness({ suite: 'tienda', port: PORT, inspectorPort: 48784 });
let resetFile;

const sql = (command) => harness.wrangler('d1', 'execute', 'jfitness', '--command', command);
const set = (fields, id = SEEDED) => sql(`UPDATE products SET ${fields} WHERE id = '${id}'`);
// En KV, con un archivo temporal de esta corrida. Las portadas llevan su tamaño como metadato, como las sube el panel
const put = (binding, key, body, metadata) => {
  const file = path.join(harness.stateDir, 'kv-valor');
  writeFileSync(file, body);
  return harness.wrangler('kv', 'key', 'put', key, '--binding', binding, '--preview', '--path', file, ...(metadata ? ['--metadata', JSON.stringify(metadata)] : []));
};
const get = (url) => fetch(`${BASE}${url}`, { redirect: 'manual' });
const html = async (url) => (await get(url)).text();

before(async () => {
  await harness.prepare();
  execFileSync(process.execPath, [path.join(root, 'scripts', 'seed.mjs')], { cwd: root, stdio: 'ignore' });
  resetFile = path.join(harness.stateDir, 'reset.sql');
  writeFileSync(resetFile, `DELETE FROM product_files;\nDELETE FROM products;\n${readFileSync(path.join(root, 'db', 'seed.sql'), 'utf8')}`);
  // La tienda se compila desde el código actual, en la carpeta de esta corrida, con la fecha fija en
  // plena promo de Navidad (1/12/2026)
  const outDir = path.join(harness.stateDir, 'dist');
  await harness.stage('compilar la tienda', async () => {
    buildStore(root, outDir, path.join(harness.stateDir, 'tmp'), { promoDate: DURING_PROMO });
  });
  put('MEDIA', `covers/${COVER}`, PNG, { size: PNG.length });
  put('MEDIA', `covers/${OLD_COVER}`, PNG, { size: PNG.length });
  put('FILES', PDF_KEY, PDF);
  await harness.startServer({}, { config: path.join(outDir, 'server', 'wrangler.json'), readyPath: '/' });
}, { timeout: 240_000 });

after(() => harness.close());

beforeEach(() => {
  harness.wrangler('d1', 'execute', 'jfitness', '--file', resetFile);
}, { timeout: 60_000 });

describe('Un producto publicado', () => {
  test('Aparece en Inicio, en el catálogo y en su ficha, con su portada', async () => {
    set(SELLABLE);
    const link = `href="/productos/${SEEDED}"`;
    assert.ok((await html('/')).includes(link));
    const catalog = await html('/productos');
    assert.ok(catalog.includes(link));
    assert.ok(catalog.includes('Guía de definición'));
    const detail = await get(`/productos/${SEEDED}`);
    assert.equal(detail.status, 200);
    const body = await detail.text();
    assert.ok(body.includes('<h1 class="jf-section-title">Guía de definición</h1>'));
    assert.ok(body.includes('Rutina completa'));
    // Durante la promo: el normal tachado, el 20% menos y el texto de la promo
    assert.match(body, /<s class="jf-price-old"><span class="jf-sr">Precio anterior: <\/span>\$\s*12\.500,50<\/s>/);
    assert.match(body, /<span class="jf-price-now"><span class="jf-sr">Precio actual: <\/span>\$\s*10\.000,40<\/span>/);
    assert.ok(body.includes('<span class="jf-price-promo">Precio de Navidad hasta el 26/12</span>'));
    assert.ok(body.includes(`src="/media/covers/${COVER}"`));
    assert.ok(body.includes('Agregar al carrito'));
    const cover = await get(`/media/covers/${COVER}`);
    assert.equal(cover.status, 200);
    assert.equal(cover.headers.get('content-type'), 'image/png');
    assert.equal(cover.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await cover.arrayBuffer()), PNG);
  });
  test('El filtro por categoría muestra solo los de esa categoría', async () => {
    set(SELLABLE);
    sql(`UPDATE products SET status = 'published', description = 'Recetas', price_cents = 100, image = '/media/covers/${OLD_COVER}' WHERE id = 'recetas-proteicas'`);
    const all = await html('/productos');
    assert.ok(all.includes('href="/productos/recetas-proteicas"') && all.includes(`href="/productos/${SEEDED}"`));
    const guides = await html('/productos?categoria=guias');
    assert.ok(guides.includes(`href="/productos/${SEEDED}"`));
    assert.ok(!guides.includes('href="/productos/recetas-proteicas"'));
  });
  test('El nombre y la descripción se muestran escapados', async () => {
    set(`${SELLABLE}, name = '<script>alert(1)</script>', description = '<img src=x onerror=alert(2)>'`);
    for (const url of ['/', '/productos', `/productos/${SEEDED}`]) {
      // Dentro de un atributo entre comillas un "<" no abre una etiqueta: Astro ahí escapa & y ", y
      // eso es lo que se revisa aparte. Fuera de los atributos no puede quedar ninguna etiqueta inyectada
      const body = await html(url);
      const outsideAttributes = body.replace(/="[^"]*"/g, '=""');
      assert.ok(!outsideAttributes.includes('<script>alert(1)</script>') && !outsideAttributes.includes('<img src=x onerror'), url);
      assert.ok(body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), url);
    }
    assert.ok((await html(`/productos/${SEEDED}`)).includes('<p>&lt;img src=x onerror=alert(2)&gt;</p>'));
  });
});

describe('Lo que no está a la venta', () => {
  test('Un borrador, un despublicado o un archivado no aparecen, y su ficha y su portada dan 404', async () => {
    for (const state of ["status = 'draft'", "status = 'unpublished'", "status = 'published', archived_at = datetime('now')"]) {
      set(`${SELLABLE}, ${state}`);
      assert.ok(!(await html('/')).includes(`/productos/${SEEDED}`), state);
      assert.ok(!(await html('/productos')).includes(`/productos/${SEEDED}`), state);
      assert.ok((await html('/productos')).includes('Todavía no hay productos disponibles.'), state);
      assert.equal((await get(`/productos/${SEEDED}`)).status, 404, state);
      assert.equal((await get(`/media/covers/${COVER}`)).status, 404, state);
    }
  });
  test('Una imagen anterior de /img/ no cuenta como portada: el producto no se muestra', async () => {
    set(`${SELLABLE}, image = '/img/productos/recetas-proteicas.webp'`);
    assert.equal((await get(`/productos/${SEEDED}`)).status, 404);
  });
  test('Solo se sirve la portada actual de un publicado, nunca otra del depósito', async () => {
    set(SELLABLE);
    assert.equal((await get(`/media/covers/${COVER}`)).status, 200);
    assert.equal((await get(`/media/covers/${OLD_COVER}`)).status, 404);
    for (const name of ['..%2F..%2Fcovers%2F' + COVER, COVER.toUpperCase(), COVER.replace('.png', '.svg'), 'x.png']) {
      assert.equal((await get(`/media/covers/${name}`)).status, 404, name);
    }
  });
});

describe('PDFs privados', () => {
  test('Ninguna dirección de la tienda entrega un PDF', async () => {
    set(SELLABLE);
    sql(`INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES ('f1', '${SEEDED}', 1, '${PDF_KEY}', 'guia.pdf', ${PDF.length}, 1)`);
    const name = PDF_KEY.slice('products/'.length);
    for (const url of [`/${PDF_KEY}`, `/media/${PDF_KEY}`, `/media/covers/${name}`, `/media/covers/${name.replace('.pdf', '.png')}`, `/products/${SEEDED}/files/f1`, `/productos/${SEEDED}/files/f1`,
      // La ruta de descarga (etapa C) sin credencial tampoco entrega nada
      `/descargas/${'a'.repeat(32)}/${SEEDED}`, `/descargas/${'a'.repeat(32)}/f1`]) {
      const response = await get(url);
      assert.notEqual(response.status, 200, url);
      assert.ok(!(response.headers.get('content-type') ?? '').includes('pdf'), url);
      assert.ok(!Buffer.from(await response.arrayBuffer()).includes(Buffer.from('%PDF-')), url);
    }
    assert.ok(!(await html(`/productos/${SEEDED}`)).includes('guia.pdf'));
  });
  test('El código de la tienda no lee el depósito de PDFs ni la tabla de archivos', () => {
    const walk = (dir) => readdirSync(dir).flatMap((item) => {
      const full = path.join(dir, item);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
    // Etapa C: solo el módulo de descargas y su ruta, que exigen una credencial válida, pueden leerlos
    const allowed = new Set([path.join(root, 'src', 'lib', 'downloads.ts'), path.join(root, 'src', 'pages', 'descargas', '[pedido]', '[producto].ts')]);
    assert.ok([...allowed].every((file) => statSync(file).isFile()));
    for (const file of walk(path.join(root, 'src')).filter((item) => /\.(ts|astro|mjs)$/.test(item) && !item.endsWith('env.d.ts') && !allowed.has(item))) {
      const source = readFileSync(file, 'utf8');
      assert.ok(!/\bFILES\b/.test(source) && !source.includes('product_files'), file);
    }
  });
});
