// /arrepentimiento sobre la tienda compilada, con Resend simulado: el botón está en el pie de todas
// las páginas, la solicitud se registra sin sesión, el código se muestra en pantalla en la misma
// respuesta (303 a la constancia) y el email con el código sale aparte (waitUntil).
// Base de prueba propia, secretos sintéticos y ninguna conexión fuera de 127.0.0.1.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startResend } from './resend-mock.mjs';
import { GUIDE, storeSetup } from './store-setup.mjs';

const RESEND_PORT = 48826;
const store = storeSetup({ suite: 'arrepentimiento', port: 48823, inspectorPort: 48824, mpPort: 48825 });
const { sql, rows } = store;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let resend;

before(async () => {
  resend = await startResend(RESEND_PORT);
  await store.start({ RESEND_API_KEY: 're_prueba_arrepentimiento', EMAIL_FROM: 'JFitness <tienda@example.com>', STORE_URL: 'https://tienda.example', RESEND_API_BASE: resend.base });
}, { timeout: 240_000 });
after(async () => {
  await store.close();
  await resend?.close();
});
beforeEach(() => {
  sql('DELETE FROM withdrawal_requests;');
  store.reset();
  resend.reset();
}, { timeout: 60_000 });

const ask = (fields, origin = store.BASE) => fetch(`${store.BASE}/arrepentimiento`, {
  method: 'POST', redirect: 'manual', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields),
});

describe('/arrepentimiento', () => {
  test('Botón visible en todas las páginas sin sesión, enlaces legales en el pie y aviso antes de pagar', async () => {
    for (const path of ['/', '/productos', '/carrito', '/mis-compras', '/terminos', '/privacidad', '/contacto', '/arrepentimiento']) {
      const response = await fetch(`${store.BASE}${path}`);
      assert.equal(response.status, 200, path);
      const html = await response.text();
      // Desde el 5 de diciembre de 2026, solo en el pie (decisión de Joaquín): sin franja arriba de la cabecera
      assert.ok(!html.includes('jf-withdrawal-bar'), `${path} sin franja de arrepentimiento`);
      const footer = html.slice(html.indexOf('<footer'));
      assert.match(footer, /<a class="jf-footer-withdrawal" href="\/arrepentimiento"[^>]*>Botón de arrepentimiento<\/a>/, path);
      for (const href of ['/terminos', '/privacidad', '/contacto']) assert.ok(html.includes(`href="${href}"`), `${path} enlaza ${href}`);
    }
    const contact = await (await fetch(`${store.BASE}/contacto`)).text();
    for (const data of ['Joaquín Darío Herrera', '20-41559125-0', 'Suipacha 1331', 'contacto@jotafitness.com.ar', '+54 9 11 6114-3857']) assert.ok(contact.includes(data), data);
    // El aviso del carrito aparece cuando hay algo para pagar; nunca una casilla de renuncia
    const cart = await fetch(`${store.BASE}/carrito`, { method: 'POST', redirect: 'manual', headers: { origin: store.BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ accion: 'agregar', producto: GUIDE }) });
    const cookie = cart.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
    const page = await (await fetch(`${store.BASE}/carrito`, { headers: { cookie } })).text();
    assert.match(page, /data-checkout-notice/);
    assert.match(page, /Producto digital \(PDF\), entrega inmediata/);
    assert.ok(!/type="checkbox"/.test(page));
  });

  test('Registra la solicitud sin sesión, muestra el código y manda un email con ese código', async () => {
    const response = await ask({ email: ' Yo@Example.com ', operacion: '192307171877' });
    assert.equal(response.status, 303);
    const location = response.headers.get('location');
    assert.match(location, /^\/arrepentimiento\?codigo=ARR-[A-Z0-9]{4}-[A-Z0-9]{4}#solicitud$/);
    const code = location.match(/ARR-[A-Z0-9-]{9}/)[0];
    const [row] = rows('SELECT code, email, operation FROM withdrawal_requests');
    assert.deepEqual({ ...row }, { code, email: 'yo@example.com', operation: '192307171877' });

    const confirmation = await (await fetch(`${store.BASE}${location.split('#')[0]}`)).text();
    assert.match(confirmation, /data-withdrawal="recibida"/);
    // Recién registrada el email puede estar pendiente o ya enviado; nunca otra cosa
    assert.match(confirmation, /data-withdrawal-email="(pendiente|enviado)"/);
    assert.ok(confirmation.includes(code));
    assert.ok(!confirmation.includes('yo@example.com'), 'la constancia no muestra el email');

    for (let index = 0; index < 50 && resend.state.delivered.length === 0; index += 1) await sleep(100);
    assert.equal(resend.state.delivered.length, 1);
    assert.deepEqual(resend.state.delivered[0].body.to, ['yo@example.com']);
    assert.ok(resend.state.delivered[0].body.text.includes(code));
    for (let index = 0; index < 50 && rows("SELECT 1 FROM withdrawal_requests WHERE email_status = 'enviado'").length === 0; index += 1) await sleep(100);
    assert.equal(rows('SELECT email_status FROM withdrawal_requests')[0].email_status, 'enviado');
    assert.match(await (await fetch(`${store.BASE}${location.split('#')[0]}`)).text(), /data-withdrawal-email="enviado"/);
    assert.equal(resend.state.delivered[0].body.reply_to, 'contacto@jotafitness.com.ar');

    // Si Resend falla, la constancia lo dice: nunca "te enviamos"
    resend.state.mode = 'error';
    const failed = (await ask({ email: 'otra@example.com' })).headers.get('location').split('#')[0];
    for (let index = 0; index < 50 && rows("SELECT 1 FROM withdrawal_requests WHERE email_status = 'fallido'").length === 0; index += 1) await sleep(100);
    const failedPage = await (await fetch(`${store.BASE}${failed}`)).text();
    assert.match(failedPage, /data-withdrawal-email="no-enviado"/);
    assert.ok(!failedPage.includes('También te enviamos'));
    resend.state.mode = 'ok';

    // Datos inválidos: 400 sin registrar; código inexistente: muestra el formulario
    assert.equal((await ask({ email: 'sin-arroba' })).status, 400);
    assert.equal((await ask({ email: 'yo@example.com', operacion: '<b>' })).status, 400);
    assert.equal(rows('SELECT count(*) AS n FROM withdrawal_requests')[0].n, 2);
    assert.match(await (await fetch(`${store.BASE}/arrepentimiento?codigo=ARR-2222-2222`)).text(), /data-withdrawal="formulario"/);
    // Otro sitio: lo rechaza Astro (checkOrigin)
    assert.equal((await ask({ email: 'yo@example.com' }, 'https://otro.example')).status, 403);
  });
});
