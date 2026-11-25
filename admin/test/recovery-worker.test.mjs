// /mis-compras sobre la tienda compilada (etapa D2.3), con Resend simulado: respuesta idéntica exista o
// no el email, envío aparte (waitUntil) y canje del enlace recibido con el mecanismo de la etapa C.
// Base de prueba propia, secretos sintéticos y ninguna conexión fuera de 127.0.0.1.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startResend } from './resend-mock.mjs';
import { GUIDE, storeSetup } from './store-setup.mjs';

const RESEND_PORT = 48812;
const COOKIE = '__Host-jf_compras';
const store = storeSetup({ suite: 'recuperacion', port: 48809, inspectorPort: 48810, mpPort: 48811 });
const { sql, rows } = store;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let resend;
let cleanup;
let counter = 0;

before(async () => {
  resend = await startResend(RESEND_PORT);
  await store.start({ RESEND_API_KEY: 're_prueba_recuperacion', EMAIL_FROM: 'JFitness <tienda@example.com>', STORE_URL: 'https://tienda.example', RESEND_API_BASE: resend.base });
  // email_log y email_log_orders no admiten borrar: entre pruebas se quitan sus disparadores, se vacían
  // y se vuelven a crear con la definición que dejó la migración
  const triggers = rows("SELECT sql FROM sqlite_master WHERE name IN ('email_log_orders_sin_delete', 'email_log_sin_delete') ORDER BY name");
  assert.equal(triggers.length, 2);
  cleanup = `DROP TRIGGER email_log_orders_sin_delete;\nDROP TRIGGER email_log_sin_delete;\nDELETE FROM email_log_orders;\nDELETE FROM email_log;\nDELETE FROM recovery_requests;\n${triggers.map((row) => `${row.sql};`).join('\n')}`;
}, { timeout: 240_000 });
after(async () => {
  await store.close();
  await resend?.close();
});
beforeEach(() => {
  sql(cleanup);
  store.reset();
  resend.reset();
}, { timeout: 60_000 });

// Pedido pagado con un pago vigente y un PDF actual del producto, armado con SQL
function paidOrder(email) {
  counter += 1;
  const id = counter.toString(16).padStart(32, 'd');
  sql(`INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash, paid_at) VALUES ('${id}', '${email}', 'paid', 1250050, 'h${id}', datetime('now'));
    INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES ('i${id}', '${id}', '${GUIDE}', 'Guía de definición', 1250050);
    INSERT INTO payments (payment_id, order_id, status, amount_cents, currency, valid, mp_updated_at) VALUES ('${7900 + counter}', '${id}', 'approved', 1250050, 'ARS', 1, '2026-01-01T00:00:00.000Z');
    INSERT OR IGNORE INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES ('f-rec', '${GUIDE}', 1, 'products/rec.pdf', 'guia.pdf', 4, 1)`);
  return id;
}
const ask = (email, origin = store.BASE) => fetch(`${store.BASE}/mis-compras`, {
  method: 'POST', redirect: 'manual', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email }),
});

describe('/mis-compras', () => {
  test('El formulario es privado; otro sitio no puede enviarlo; un email inválido se informa sin enviar nada', async () => {
    const page = await fetch(`${store.BASE}/mis-compras`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('x-robots-tag'), 'noindex');
    assert.match(await page.text(), /data-recovery="formulario"/);
    paidOrder('yo@example.com');
    const foreign = await ask('yo@example.com', 'https://otro.example');
    assert.equal(foreign.status, 403);
    await foreign.text();
    const invalid = await ask('no es un email');
    assert.equal(invalid.status, 400);
    assert.match(await invalid.text(), /data-recovery="error"/);
    await sleep(1_500);
    assert.equal(resend.state.requests.length, 0);
    assert.equal(rows('SELECT count(*) AS n FROM recovery_requests')[0].n, 0);
  }, { timeout: 120_000 });

  test('La respuesta es idéntica exista o no el email; solo el que tiene compras recibe el mensaje, y su enlace se canjea por la cookie', async () => {
    const order = paidOrder('yo@example.com');
    const responses = [];
    for (const email of ['nadie@example.com', 'yo@example.com']) {
      const response = await ask(email);
      responses.push({ status: response.status, location: response.headers.get('location'), cookies: response.headers.getSetCookie(), body: await response.text() });
    }
    assert.deepEqual(responses[0], responses[1]);
    assert.equal(responses[0].status, 303);
    assert.equal(responses[0].location, '/mis-compras?enviado=1');
    assert.deepEqual(responses[0].cookies, []);
    assert.match(await (await fetch(`${store.BASE}/mis-compras?enviado=1`)).text(), /data-recovery="enviado"/);
    // Las dos solicitudes cuentan; solo una tiene compras y recibe el mensaje
    const deadline = Date.now() + 20_000;
    while (resend.state.delivered.length < 1) {
      if (Date.now() > deadline) throw new Error('El mensaje no llegó a Resend en 20 segundos');
      await sleep(250);
    }
    await sleep(1_500);
    assert.equal(resend.state.requests.length, 1);
    assert.deepEqual(resend.state.requests[0].body.to, ['yo@example.com']);
    assert.equal(rows('SELECT count(*) AS n FROM recovery_requests')[0].n, 2);
    assert.deepEqual(rows("SELECT kind, status FROM email_log"), [{ kind: 'recuperacion', status: 'enviado' }]);
    // El enlace del mensaje se canjea igual que el del email de compra (etapa C)
    const credential = resend.state.requests[0].body.text.match(/https:\/\/tienda\.example\/descargas#(\S+)/)[1];
    assert.equal(credential.slice(0, 32), order);
    const redeemed = await fetch(`${store.BASE}/api/acceso`, { method: 'POST', headers: { origin: store.BASE, 'content-type': 'application/json' }, body: JSON.stringify({ credencial: credential }) });
    assert.equal(redeemed.status, 204);
    const cookie = redeemed.headers.getSetCookie().find((line) => line.startsWith(`${COOKIE}=`)).split(';')[0];
    assert.equal(cookie, `${COOKIE}=${credential}`);
    const downloads = await (await fetch(`${store.BASE}/descargas`, { headers: { cookie } })).text();
    assert.ok(downloads.includes(`/descargas/${order}/${GUIDE}`));
  }, { timeout: 120_000 });
});
