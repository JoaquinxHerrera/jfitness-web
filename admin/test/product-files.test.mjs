// Pruebas de productos, parte 7: PDFs contra un Worker real (ver products-setup.mjs). Subir versiones,
// conservar las anteriores, descargar y las protecciones. Las fallas del depósito y de la base, y las
// condiciones del SQL, están en files.test.mjs.
import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, test } from 'node:test';
import { BASE, SEEDED, cookie, csrf, page, post, req, rows, setupProducts, sql, text } from './products-setup.mjs';

const PORT = 48781;
setupProducts({ suite: 'productos-pdf', port: PORT, inspectorPort: 48782 });

const PDF = Buffer.from('%PDF-1.4\n%primera versión\n%%EOF\n');
const PDF2 = Buffer.from('%PDF-1.7\n%segunda versión\n%%EOF\n');
const MB20 = 20 * 1024 * 1024;
const ARCHIVED = 'Este producto está archivado. Restauralo para poder editarlo.';

// Como lo envía el script del panel: el archivo tal cual, con su nombre y tipo en encabezados
function upload(bytes, { id = SEEDED, name = 'guia.pdf', type = 'application/pdf', token = csrf, headers = {} } = {}) {
  const sent = { origin: BASE, cookie, 'content-type': type, 'x-file-name': encodeURIComponent(name), ...headers };
  if (token !== null) sent['x-csrf-token'] = token;
  return req(`/products/${id}/pdf`, { method: 'POST', headers: sent, body: bytes });
}
const versions = (id = SEEDED) => rows(`SELECT id, version, is_current, file_name, size_bytes, r2_key FROM product_files WHERE product_id = '${id}' ORDER BY version`);
const audits = () => rows("SELECT detail FROM admin_audit_log WHERE action = 'pdf_subido' ORDER BY created_at, detail").map((row) => row.detail);
const download = (fileId, id = SEEDED, headers = { cookie }) => req(`/products/${id}/files/${fileId}`, { headers });

// Un pedido escrito a mano, para mandar lo que un navegador nunca manda. Devuelve la respuesta en
// texto, o lo que haya llegado si el servidor cierra la conexión
function raw(head, body) {
  return new Promise((resolve) => {
    const socket = net.connect(PORT, '127.0.0.1');
    let answer = '';
    const done = () => resolve(answer);
    socket.setTimeout(15000, () => socket.destroy());
    socket.on('data', (chunk) => { answer += chunk; });
    socket.on('close', done);
    socket.on('error', () => {});
    socket.write(head);
    socket.end(body);
  });
}
const rawHead = (lines) => `${[`POST /products/${SEEDED}/pdf HTTP/1.1`, `Host: 127.0.0.1:${PORT}`, `Origin: ${BASE}`, `Cookie: ${cookie}`, `X-CSRF-Token: ${csrf}`, 'X-File-Name: guia.pdf', 'Content-Type: application/pdf', 'Connection: close', ...lines].join('\r\n')}\r\n\r\n`;

describe('Subir un PDF', () => {
  test('Un PDF queda como versión 1 actual, se ve en la edición y se descarga tal cual', async () => {
    const response = await upload(PDF, { name: 'Guía de definición.pdf' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { location: `/products/${SEEDED}?hecho=pdf` });
    const [file, ...others] = versions();
    assert.equal(others.length, 0);
    assert.deepEqual([file.version, file.is_current, file.file_name, file.size_bytes], [1, 1, 'Guía de definición.pdf', PDF.length]);
    assert.match(file.r2_key, /^products\/[0-9a-f-]{36}\.pdf$/);
    assert.deepEqual(audits(), [`${SEEDED} v1 ${file.r2_key}`]);

    const html = await text(`/products/${SEEDED}?hecho=pdf`);
    assert.ok(html.includes('PDF guardado.'));
    assert.ok(html.includes('<strong>Versión 1</strong> <span class="state published">Actual</span>'));
    assert.ok(html.includes('Guía de definición.pdf'));
    assert.ok(html.includes(`<a href="/products/${SEEDED}/files/${file.id}">Descargar</a>`));
    assert.ok(html.includes('Subir nueva versión'));
    assert.ok(!html.includes('<li>PDF actual</li>'), 'ya no falta el PDF para publicar');
    assert.ok(!html.includes(file.r2_key), 'la clave del depósito no se muestra');

    const served = await download(file.id);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'application/pdf');
    assert.ok(served.headers.get('content-disposition').startsWith('attachment; '));
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(served.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), PDF);
  });

  test('Una versión nueva queda como actual y las anteriores se conservan y se descargan', async () => {
    assert.equal((await upload(PDF, { name: 'uno.pdf' })).status, 200);
    assert.equal((await upload(PDF2, { name: 'dos.pdf' })).status, 200);
    const [first, second] = versions();
    assert.deepEqual([first.version, first.is_current, second.version, second.is_current], [1, 0, 2, 1]);
    assert.deepEqual(Buffer.from(await (await download(first.id)).arrayBuffer()), PDF);
    assert.deepEqual(Buffer.from(await (await download(second.id)).arrayBuffer()), PDF2);
    const html = await text(`/products/${SEEDED}`);
    assert.ok(html.indexOf('<strong>Versión 2</strong> <span class="state published">Actual</span>') < html.indexOf('<strong>Versión 1</strong>'));
    assert.ok(!html.includes('<strong>Versión 1</strong> <span'));
    assert.equal(audits().length, 2);
  });

  test('Lo que no es un PDF, o no dice serlo, se rechaza sin guardar nada', async () => {
    const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const cases = [
      [upload(PNG, { name: 'foto.pdf' }), 'El archivo no es un PDF.'],
      [upload(Buffer.from('<script>alert(1)</script>'), { name: 'falso.pdf' }), 'El archivo no es un PDF.'],
      [upload(PDF, { name: 'guia.txt' }), 'El archivo tiene que ser un PDF, con extensión .pdf.'],
      [upload(PDF, { name: '../guia.pdf' }), 'El archivo tiene que ser un PDF, con extensión .pdf.'],
      [upload(PDF, { type: 'text/html' }), 'El nombre o el tipo del archivo no coinciden con un PDF.'],
      [upload(Buffer.alloc(0)), 'El archivo está vacío.'],
    ];
    for (const [pending, error] of cases) {
      const response = await pending;
      assert.equal(response.status, 422, error);
      assert.deepEqual(await response.json(), { error });
    }
    assert.deepEqual([versions().length, audits().length], [0, 0]);
  });

  test('Hasta 20 MB se acepta; más se rechaza sin leerlo', async () => {
    const limit = Buffer.concat([PDF, Buffer.alloc(MB20 - PDF.length)]);
    assert.equal((await upload(limit)).status, 200);
    const over = await upload(Buffer.concat([limit, Buffer.alloc(1)]));
    assert.equal(over.status, 413);
    const [file, ...others] = versions();
    assert.deepEqual([others.length, file.size_bytes], [0, MB20]);
    const served = await download(file.id);
    assert.equal(served.headers.get('content-length'), String(MB20));
    assert.equal((await served.arrayBuffer()).byteLength, MB20);
  });

  // En local, el servidor de Wrangler corta estos pedidos antes de que lleguen al panel ("Network
  // connection lost"): esta prueba verifica el resultado, no el conteo propio de bytes, que se
  // prueba en files.test.mjs
  test('Un cuerpo que no coincide con el tamaño declarado no guarda nada', async () => {
    // Declara 40 bytes y manda más con otra codificación: no puede pasar el límite declarado
    const body = Buffer.concat([PDF, Buffer.alloc(200)]);
    const chunked = await raw(rawHead(['Content-Length: 40', 'Transfer-Encoding: chunked']), `${body.length.toString(16)}\r\n${body.toString('latin1')}\r\n0\r\n\r\n`);
    assert.ok(!chunked.includes('"location"'), chunked);
    // Declara 1000 bytes y corta antes
    const short = await raw(rawHead(['Content-Length: 1000']), PDF);
    assert.ok(!short.includes('"location"'), short);
    assert.deepEqual([versions().length, audits().length], [0, 0]);
  });
});

describe('Estados', () => {
  test('Un archivado no cambia su PDF, pero se sigue descargando', async () => {
    assert.equal((await upload(PDF)).status, 200);
    sql(`UPDATE products SET archived_at = datetime('now') WHERE id = '${SEEDED}'`);
    const response = await upload(PDF2);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: ARCHIVED });
    const [file, ...others] = versions();
    assert.equal(others.length, 0);
    assert.equal((await download(file.id)).status, 200);
    const html = await text(`/products/${SEEDED}`);
    assert.ok(html.includes('Restauralo para cambiar el PDF.'));
    assert.ok(!html.includes('class="pdf-form"'));
  });

  test('Un publicado sube versiones nuevas y nunca queda sin PDF actual', async () => {
    assert.equal((await upload(PDF)).status, 200);
    sql(`UPDATE products SET status = 'published' WHERE id = '${SEEDED}'`);
    assert.equal((await upload(PDF2)).status, 200);
    assert.deepEqual(versions().map((file) => file.is_current), [0, 1]);
    // No existe forma de quitar el PDF
    for (const path of [`/products/${SEEDED}/pdf/remove`, `/products/${SEEDED}/files/${versions()[1].id}`]) {
      assert.equal((await post(path, {})).status, 404, path);
    }
    assert.deepEqual(versions().map((file) => file.is_current), [0, 1]);
  });
});

describe('Protección', () => {
  test('Sin sesión no se sube ni se descarga', async () => {
    assert.equal((await upload(PDF)).status, 200);
    const [file] = versions();
    assert.equal((await upload(PDF2, { headers: { cookie: '' } })).status, 401);
    const anonymous = await download(file.id, SEEDED, {});
    assert.equal(anonymous.status, 303);
    assert.equal(anonymous.headers.get('location'), '/login');
    assert.equal(versions().length, 1);
  });

  test('Sin token CSRF, con uno falso o desde otro origen no se sube', async () => {
    assert.equal((await upload(PDF, { token: null })).status, 403);
    assert.equal((await upload(PDF, { token: 'f'.repeat(64) })).status, 403);
    assert.equal((await upload(PDF, { headers: { origin: 'http://127.0.0.1:1' } })).status, 403);
    assert.deepEqual([versions().length, audits().length], [0, 0]);
  });

  test('Solo se descarga una versión del producto indicado, por su identificador', async () => {
    assert.equal((await upload(PDF)).status, 200);
    const [file] = versions();
    const other = 'recetas-proteicas';
    for (const [fileId, id] of [[file.id, other], ['no-existe', SEEDED], [encodeURIComponent(file.r2_key), SEEDED], [`..%2F${file.id}`, SEEDED]]) {
      assert.equal((await download(fileId, id)).status, 404, `${id} ${fileId}`);
    }
    assert.equal((await upload(PDF, { id: 'no-existe' })).status, 404);
  });

  test('El nombre del archivo se muestra escapado y la política solo deja hablar con el panel', async () => {
    const name = '<img src=x onerror=alert(1)> "guía".pdf';
    assert.equal((await upload(PDF, { name })).status, 200);
    const response = await page(`/products/${SEEDED}`);
    const html = await response.text();
    assert.ok(!html.includes('<img src=x'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt; &quot;guía&quot;.pdf'));
    const [file] = versions();
    const served = await download(file.id);
    assert.equal(served.headers.get('content-disposition'), `attachment; filename="<img src=x onerror=alert(1)> _gu_a_.pdf"; filename*=UTF-8''%3Cimg%20src%3Dx%20onerror%3Dalert%281%29%3E%20%22gu%C3%ADa%22.pdf`);
    const policy = response.headers.get('content-security-policy');
    assert.deepEqual(policy.match(/connect-src [^;]*/g), ["connect-src 'self'"]);
  });
});
