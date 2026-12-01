// Acceso y descargas sobre la tienda compilada (MVP, etapa C): canje del enlace (/api/acceso), cookie
// de compras, página /descargas, descarga privada desde el depósito y descarga inmediata al volver de
// Mercado Pago. Secreto sintético del harness y un PDF de prueba; Mercado Pago simulado.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { checkoutKey, GUIDE, RECIPES, storeSetup } from './store-setup.mjs';

const store = storeSetup({ suite: 'descargas', port: 48801, inspectorPort: 48802, mpPort: 48803 });
const { BASE, sql, rows } = store;
const PDF = Buffer.from('%PDF-1.4\n%compra de prueba\n%%EOF\n');
const PDF_KEY = 'products/423e4567-e89b-42d3-a456-426614174000.pdf';
const COOKIE = '__Host-jf_compras';
let counter = 0;

// Cada petición en una conexión propia (agent: false), sin el grupo de conexiones de fetch: reutilizar
// una conexión que el servidor local ya cerró daba ECONNRESET antes de llegar al Worker. Devuelve una
// Response estándar, como fetch, sin seguir redirecciones
function send(method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${BASE}${path}`, { method, headers, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const out = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const item of Array.isArray(value) ? value : [value]) out.append(name, item);
        }
        const status = response.statusCode;
        resolve(new Response([101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: out }));
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

// Canje por socket crudo, para controlar Content-Length, el envío por partes y un cuerpo que no termina.
// Manda la cabecera y cada parte tras `gap` ms, sin cerrar; devuelve el estado, si hubo cookie y los ms
// hasta la primera respuesta
function rawRedeem(headerLines, parts, { gap = 0 } = {}) {
  const port = Number(new URL(BASE).port);
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let started = 0;
    let data = '';
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      const status = Number(data.match(/^HTTP\/1\.1 (\d{3})/)?.[1]);
      resolve({ status, cookie: new RegExp(`^set-cookie: ${COOKIE}=`, 'im').test(data), ms: Date.now() - started });
    };
    const timer = setTimeout(() => { socket.destroy(); resolve({ status: 'sin respuesta', cookie: false, ms: Date.now() - started }); }, 10_000);
    socket.on('connect', async () => {
      socket.write([`POST /api/acceso HTTP/1.1`, `Host: 127.0.0.1:${port}`, `Origin: ${BASE}`, 'Content-Type: application/json', 'Connection: close', ...headerLines, '', ''].join('\r\n'));
      started = Date.now();
      for (const part of parts) {
        if (gap) await new Promise((done) => setTimeout(done, gap));
        if (socket.destroyed) return;
        socket.write(part);
      }
    });
    socket.on('data', (chunk) => { data += chunk; if (data.includes('\r\n\r\n')) finish(); });
    socket.on('error', (error) => { if (!data) { clearTimeout(timer); reject(error); } });
  });
}
const chunked = (...parts) => [...parts.map((part) => `${Buffer.byteLength(part).toString(16)}\r\n${part}\r\n`), '0\r\n\r\n'];

before(async () => {
  await store.start({ PUBLIC_SITE_URL: 'https://tienda.example' });
  // El PDF en KV (FILES), desde un archivo de esta corrida
  const file = path.join(store.harness.stateDir, 'compra.pdf');
  writeFileSync(file, PDF);
  store.harness.wrangler('kv', 'key', 'put', PDF_KEY, '--binding', 'FILES', '--preview', '--path', file);
}, { timeout: 240_000 });
after(() => store.close());
beforeEach(() => {
  store.reset();
  sql(`INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES ('f1', '${GUIDE}', 1, '${PDF_KEY}', 'Guía de definición.pdf', ${PDF.length}, 1)`);
}, { timeout: 60_000 });

const credential = (order, version = 1) => `${order}.${createHmac('sha256', store.secret).update(`jf-acceso:v1:${order}:${version}`).digest('base64url')}`;

// Un pedido pagado con un pago vigente, armado con SQL
function paidOrder(product = GUIDE) {
  counter += 1;
  const id = counter.toString(16).padStart(32, 'c');
  sql(`INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES ('${id}', 'a@b.co', 'paid', 1250050, 'h${id}');
    INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES ('i${id}', '${id}', '${product}', 'Guía de definición', 1250050);
    INSERT INTO payments (payment_id, order_id, status, amount_cents, currency, valid, mp_updated_at) VALUES ('${7700 + counter}', '${id}', 'approved', 1250050, 'ARS', 1, '2026-01-01T00:00:00.000Z')`);
  return id;
}

const cookieOf = (response) => response.headers.getSetCookie().find((line) => line.startsWith(`${COOKIE}=`));
const redeem = (body, { origin = BASE, type = 'application/json', method = 'POST', cookie = '' } = {}) => send(method, '/api/acceso',
  { ...(origin ? { origin } : {}), ...(type ? { 'content-type': type } : {}), ...(cookie ? { cookie } : {}) },
  method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined);
const download = (path, cookie = '') => send('GET', path, cookie ? { cookie: `${COOKIE}=${cookie}` } : {});
const attempts = () => rows('SELECT count(*) AS n FROM access_attempts')[0].n;
const hasPdf = async (response) => Buffer.from(await response.arrayBuffer()).includes(Buffer.from('%PDF-'));

describe('Canje del enlace', () => {
  test('Una credencial válida deja la cookie con sus atributos y responde 204 sin cuerpo', async () => {
    const order = paidOrder();
    const response = await redeem({ credencial: credential(order) });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    const line = cookieOf(response);
    assert.ok(line);
    assert.ok(line.startsWith(`${COOKIE}=${credential(order)};`));
    for (const attribute of [/; Path=\//, /; Secure/i, /; HttpOnly/i, /; SameSite=Lax/i, /; Max-Age=15552000/]) assert.match(line, attribute);
    assert.doesNotMatch(line, /Domain=/i);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(attempts(), 1);
  });

  test('Otro origen, sin origen, sin JSON o con otro método: rechazado sin consumir intentos; inválida: 400 y consume', async () => {
    const order = paidOrder();
    assert.equal((await redeem({ credencial: credential(order) }, { origin: 'https://otro.example' })).status, 403);
    assert.equal((await redeem({ credencial: credential(order) }, { origin: null })).status, 403);
    assert.equal((await redeem({ credencial: credential(order) }, { type: 'text/plain' })).status, 415);
    assert.equal((await redeem({ credencial: credential(order) }, { type: 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await redeem(null, { method: 'GET' })).status, 404);
    assert.equal(attempts(), 0);
    // Misma respuesta para una firma alterada, otra versión, un pedido inexistente o un cuerpo mal formado
    // La firma alterada cambia su último carácter por otro distinto (si ya era "A", con "A" quedaría igual)
    const valid = credential(order);
    const altered = `${valid.slice(0, -1)}${valid.endsWith('A') ? 'B' : 'A'}`;
    assert.notEqual(altered, valid);
    for (const body of [{ credencial: altered }, { credencial: credential(order, 2) }, { credencial: credential('e'.repeat(32)) }, '{nada', { otra: 1 }]) {
      const response = await redeem(body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(cookieOf(response), undefined);
    }
    assert.equal(attempts(), 5);
  });

  test('El cuerpo se lee hasta 512 bytes y con tope de tiempo, sin creer en Content-Length; cada uno consume su intento', async () => {
    const order = paidOrder();
    const valid = JSON.stringify({ credencial: credential(order) });
    // Mismo JSON válido con espacios adelante: solo el tamaño lo hace inválido
    const big = ' '.repeat(600 - valid.length) + valid;
    const results = {};
    // Válido enviado por partes, sin Content-Length
    results.porPartes = await rawRedeem(['Transfer-Encoding: chunked'], chunked(valid.slice(0, 20), valid.slice(20, 50), valid.slice(50)), { gap: 50 });
    // Más de 512 bytes con Content-Length correcto
    results.grande = await rawRedeem([`Content-Length: ${big.length}`], [big]);
    // Más de 512 bytes por partes, sin Content-Length
    results.grandePorPartes = await rawRedeem(['Transfer-Encoding: chunked'], chunked(big.slice(0, 300), big.slice(300)), { gap: 50 });
    // Content-Length falso y chico: el resto no es cuerpo, y lo leído no es una credencial
    results.largoFalso = await rawRedeem(['Content-Length: 100'], [big]);
    // Content-Length mayor a 512 declarado: se rechaza sin leer
    results.largoGrande = await rawRedeem(['Content-Length: 100000'], [big]);
    // Incompleto: declara 300 y manda 100 sin terminar
    results.incompleto = await rawRedeem(['Content-Length: 300'], [big.slice(0, 100)]);
    // Por partes, de a poco y sin terminar nunca
    results.lento = await rawRedeem(['Transfer-Encoding: chunked'], Array.from({ length: 40 }, () => '1\r\n \r\n'), { gap: 100 });
    assert.deepEqual(Object.fromEntries(Object.entries(results).map(([name, { status, cookie }]) => [name, [status, cookie]])), {
      porPartes: [204, true], grande: [400, false], grandePorPartes: [400, false], largoFalso: [400, false], largoGrande: [400, false], incompleto: [400, false], lento: [400, false],
    });
    // El tope corta la espera: ni antes ni mucho después de 2 s
    for (const name of ['incompleto', 'lento']) assert.ok(results[name].ms >= 1800 && results[name].ms < 5000, `${name}: ${results[name].ms} ms`);
    assert.ok(results.largoGrande.ms < 1000, `largoGrande: ${results.largoGrande.ms} ms`);
    assert.equal(attempts(), 7);
  });

  test('20 intentos por IP cada 10 minutos: 25 a la vez dan exactamente 20 turnos', async () => {
    const responses = await Promise.all(Array.from({ length: 25 }, () => redeem({ credencial: credential('e'.repeat(32)) })));
    const statuses = responses.map((response) => response.status);
    assert.equal(statuses.filter((status) => status === 400).length, 20);
    assert.equal(statuses.filter((status) => status === 429).length, 5);
    assert.equal(attempts(), 20);
    // X-Forwarded-For o X-Real-IP con otro valor no dan un turno nuevo
    const spoofed = await send('POST', '/api/acceso', { origin: BASE, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7', 'x-real-ip': '198.51.100.8' }, '{}');
    assert.equal(spoofed.status, 429);
  });
});

describe('Página y descargas', () => {
  test('La página lista lo comprado sin mostrar credenciales, con CSP y sin caché', async () => {
    const order = paidOrder();
    const response = await download('/descargas', credential(order));
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, new RegExp(`href="/descargas/${order}/${GUIDE}"`));
    assert.ok(!html.includes(credential(order).split('.')[1]));
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'; script-src 'self';.*frame-ancestors 'none'/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(html, /<script src="\/js\/descargas\.js" defer>/);
    assert.match(html, /<noscript>/);
    // Sin cookie: nada para descargar
    assert.match(await (await download('/descargas')).text(), /data-downloads="vacio"/);
  });

  test('Con la credencial del pedido se descarga el PDF actual y sube el contador', async () => {
    const order = paidOrder();
    const response = await download(`/descargas/${order}/${GUIDE}`, credential(order));
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PDF);
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="Gu-a-de-definici-n.pdf"');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.deepEqual(rows(`SELECT download_count FROM order_items WHERE order_id = '${order}'`), [{ download_count: 1 }]);
  });

  test('Manipular el pedido, el producto, la cookie o la dirección nunca entrega el PDF', async () => {
    const mine = paidOrder();
    const other = paidOrder();
    const recipes = paidOrder(RECIPES);
    const cases = [
      ['pedido ajeno con mi cookie', `/descargas/${other}/${GUIDE}`, credential(mine)],
      ['producto que no es del pedido', `/descargas/${recipes}/${GUIDE}`, credential(recipes)],
      ['sin cookie', `/descargas/${mine}/${GUIDE}`, ''],
      ['credencial de otro pedido', `/descargas/${mine}/${GUIDE}`, credential(other).replace(other, mine)],
      ['cookie alterada', `/descargas/${mine}/${GUIDE}`, `${credential(mine).slice(0, -2)}AA`],
      ['pedido inexistente', `/descargas/${'e'.repeat(32)}/${GUIDE}`, credential('e'.repeat(32))],
      ['pedido en mayúsculas', `/descargas/${mine.toUpperCase()}/${GUIDE}`, credential(mine)],
      ['ruta con ..', `/descargas/${mine}/..%2F..%2Fproducts`, credential(mine)],
      ['clave del depósito en la dirección', `/descargas/${mine}/${encodeURIComponent(PDF_KEY)}`, credential(mine)],
    ];
    for (const [name, path, cookie] of cases) {
      const response = await download(path, cookie);
      assert.notEqual(response.status, 200, name);
      assert.ok(!(response.headers.get('content-type') ?? '').includes('pdf'), name);
      assert.equal(await hasPdf(response), false, name);
    }
    assert.equal(rows('SELECT sum(download_count) AS n FROM order_items')[0].n, 0);
  });

  test('Devuelto, sin pago vigente, ítem bloqueado o acceso revocado: sin descarga; la cookie se limpia al revocar', async () => {
    const refunded = paidOrder();
    sql(`UPDATE payments SET status = 'refunded' WHERE order_id = '${refunded}'; UPDATE orders SET status = 'refunded' WHERE id = '${refunded}'`);
    const misaligned = paidOrder();
    sql(`DELETE FROM payments WHERE order_id = '${misaligned}'`);
    const blocked = paidOrder();
    sql(`UPDATE order_items SET blocked = 1 WHERE order_id = '${blocked}'`);
    const revoked = paidOrder();
    sql(`UPDATE orders SET access_version = 2 WHERE id = '${revoked}'`);
    for (const [name, order] of [['devuelto', refunded], ['pagado sin pago vigente', misaligned], ['ítem bloqueado', blocked], ['revocado', revoked]]) {
      const response = await download(`/descargas/${order}/${GUIDE}`, credential(order));
      assert.equal(response.status, 404, name);
      assert.equal(await hasPdf(response), false, name);
    }
    const page = await download('/descargas', credential(revoked));
    const line = cookieOf(page);
    assert.ok(line && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(line), 'la credencial revocada sale de la cookie');
    // La credencial de la versión nueva sí vale
    assert.equal((await download(`/descargas/${revoked}/${GUIDE}`, credential(revoked, 2))).status, 200);
  });
});

describe('Descarga inmediata al volver de Mercado Pago', () => {
  test('"Ir a pagar" guarda la credencial; con el pago aprobado, el retorno ofrece la descarga; otro navegador no', async () => {
    const user = store.browser();
    await user.post({ accion: 'agregar', producto: GUIDE });
    await user.post({ accion: 'pagar', clave: checkoutKey(await user.page('/carrito')), email: 'a@b.co' });
    const [{ id: order }] = rows('SELECT id FROM orders');
    assert.equal(user.jar.get(COOKIE), credential(order));
    store.mp.addPayment('7801', { order, amount: 12500.5 });
    const html = await user.page(`/compra/exito?payment_id=7801&external_reference=${order}`);
    assert.match(html, /data-result="aprobado"/);
    assert.match(html, new RegExp(`href="/descargas/${order}/${GUIDE}"`));
    assert.ok(!html.includes(credential(order).split('.')[1]));
    const file = await download(`/descargas/${order}/${GUIDE}`, user.jar.get(COOKIE));
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), PDF);
    // Otro navegador, sin la cookie: aprobado, sin enlace de descarga
    sql('DELETE FROM return_checks');
    const stranger = store.browser();
    const plain = await stranger.page(`/compra/exito?payment_id=7801&external_reference=${order}`);
    assert.match(plain, /data-result="aprobado"/);
    assert.ok(!plain.includes(`/descargas/${order}`));
  });

  test('Ninguna credencial queda en el registro del Worker', async () => {
    const order = paidOrder();
    await redeem({ credencial: credential(order) });
    await download(`/descargas/${order}/${GUIDE}`, credential(order));
    await redeem({ credencial: `${credential(order).slice(0, -1)}B` });
    const log = readFileSync(store.harness.logFile, 'utf8');
    assert.ok(!log.includes(credential(order).split('.')[1]));
    assert.ok(!log.includes(store.secret));
  });
});
