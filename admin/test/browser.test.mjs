// Pruebas del panel en Chrome real contra un Worker real (workerd). Cubren lo que un cliente HTTP
// no ve: qué envía el navegador (Origin) y qué acepta (cookies). Fue así como apareció el fallo
// de Origin: null, que rechazaba el formulario propio. No lee admin/.dev.vars. Chrome corre sin salida
// a la red y su net-log se revisa al cerrar (ver network-check.mjs).
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { BROWSER_LAUNCH_MS, createHarness } from './harness.mjs';
import { CHROME_NETWORK_ARGS, analyzeNetLog } from './network-check.mjs';
import { hashPassword, randomHex } from '../src/crypto.ts';

const PORT = 48751;
const ATTACKER_PORT = 48753;
const BASE = `http://127.0.0.1:${PORT}`;
const EMAIL = 'prueba@example.com';
const PASSWORD = randomHex(16);
const SALT = randomHex(16);
const SESSION = '__Host-jf_admin';
const RELOAD_WAIT_MS = 5000;
const harness = createHarness({ suite: 'chrome', port: PORT, inspectorPort: 48752 });
const LOG_DIR = path.dirname(harness.logFile);
const NETLOG = path.join(LOG_DIR, 'chrome-netlog.json');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ];
  const found = candidates.find((file) => file && existsSync(file));
  if (!found) throw new Error('No se encontró Chrome. Indicá su ruta con la variable CHROME_PATH.');
  return found;
}

const sql = (command) => harness.wrangler('d1', 'execute', 'jfitness', '--command', command);

let browser, attacker, context, page;
const posts = [];

before(async () => {
  await harness.prepare();
  await harness.startServer({
    AUTH_MODE: 'local',
    LOCAL_DEV_MARKER: 'jfitness-local-only',
    ADMIN_EMAIL: EMAIL,
    ADMIN_PASSWORD_SALT: SALT,
    ADMIN_PASSWORD_HASH: await hashPassword(PASSWORD, SALT),
    SESSION_SECRET: randomHex(),
  });

  // Sitio ajeno que intenta enviar un formulario al panel
  await harness.stage('iniciar sitio ajeno', async () => {
    attacker = http.createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      const csrf = new URL(request.url, BASE).searchParams.get('csrf') ?? 'x';
      response.end(`<form id="f" method="post" action="${BASE}/logout"><input name="csrf" value="${csrf}"></form>`);
    });
    await new Promise((resolve, reject) => {
      attacker.once('error', reject);
      attacker.listen(ATTACKER_PORT, '127.0.0.1', resolve);
    });
  });

  await harness.stage('abrir Chrome', async () => {
    browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, timeout: BROWSER_LAUNCH_MS, args: [...CHROME_NETWORK_ARGS, `--log-net-log=${NETLOG}`] });
    harness.track(browser.process().pid);
  });
}, { timeout: 120000 });

after(async () => {
  await harness.stage('cerrar Chrome', async () => {
    const pid = browser?.process()?.pid;
    await Promise.race([browser?.close(), new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (pid) harness.untrack(pid);
  }).catch(() => {});
  // El corredor lee este informe: una conexión externa de Chrome invalida la corrida
  if (browser) {
    await harness.stage('revisar la red de Chrome', async () => {
      const { violations, probes, blockedRequests } = analyzeNetLog(NETLOG);
      writeFileSync(path.join(LOG_DIR, 'red-chrome.json'), `${JSON.stringify({ netlog: NETLOG, violations, probes, blockedRequests }, null, 2)}\n`);
      harness.log(`red de Chrome: ${violations.length} conexiones externas, ${probes.length} sondas UDP sin envío, ${blockedRequests.length} solicitudes internas detenidas en el proxy local`);
    }).catch(() => {});
  }
  attacker?.close();
  await harness.close();
});

// Cada prueba arranca con un navegador limpio, sin cookies
beforeEach(async () => {
  await context?.close();
  context = await browser.createBrowserContext();
  page = await context.newPage();
  posts.length = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST') posts.push({ url: request.url(), origin: request.headers().origin });
  });
  sql('DELETE FROM admin_login_attempts');
});

const pathname = () => new URL(page.url()).pathname;

async function submit(email, password) {
  await page.waitForSelector('input[name=email]');
  await page.type('input[name=email]', email);
  await page.type('input[name=password]', password);
  const [response] = await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('button[type=submit]')]);
  return response;
}

async function login() {
  await page.goto(`${BASE}/login`);
  await submit(EMAIL, PASSWORD);
  assert.equal(pathname(), '/');
}

const logout = () => Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('form[action="/logout"] button')]);
// Se navega en otra pestaña: el CSP del panel bloquea fetch desde sus páginas, y no se relaja para probar
async function apiStatus() {
  const tab = await context.newPage();
  const response = await tab.goto(`${BASE}/api/session`);
  const status = response.status();
  await tab.close();
  return status;
}
const sessionCookie = async () => (await context.cookies()).find((cookie) => cookie.name === SESSION);

describe('Sin sesión', () => {
  test('La raíz redirige al inicio de sesión', async () => {
    await page.goto(`${BASE}/`);
    assert.equal(pathname(), '/login');
    assert.equal(await page.$('form[action="/logout"]'), null);
  });
  test('Una ruta inventada no muestra contenido', async () => {
    await page.goto(`${BASE}/products`);
    assert.equal(pathname(), '/login');
  });
  test('La API responde 401 desde el navegador', async () => {
    await page.goto(`${BASE}/login`);
    assert.equal(await apiStatus(), 401);
  });
});

describe('Inicio de sesión', () => {
  test('Abrir el formulario no dispara pedidos que reemplacen su token', async () => {
    const requests = [];
    page.on('request', (request) => requests.push(new URL(request.url()).pathname));
    await page.goto(`${BASE}/login`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.deepEqual(requests.filter((item) => item.startsWith('/')), ['/login']);
  });
  test('El navegador envía el Origin real, no null', async () => {
    await page.goto(`${BASE}/login`);
    await submit(EMAIL, 'incorrecta');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].origin, BASE);
  });
  test('Contraseña incorrecta: mensaje de error, no un rechazo del formulario', async () => {
    await page.goto(`${BASE}/login`);
    const response = await submit(EMAIL, 'incorrecta');
    assert.equal(response.status(), 401);
    assert.equal(await page.$eval('[role=alert]', (item) => item.textContent), 'Email o contraseña incorrectos.');
    assert.equal(await sessionCookie(), undefined);
  });
  test('Credenciales correctas dan acceso autenticado', async () => {
    await login();
    assert.ok((await page.$eval('main', (item) => item.textContent)).includes(EMAIL));
    assert.equal(await apiStatus(), 200);
  });
  test('Chrome acepta la cookie segura en 127.0.0.1', async () => {
    await login();
    const cookie = await sessionCookie();
    assert.ok(cookie, 'el navegador descartó la cookie');
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.secure, true);
    assert.equal(cookie.sameSite, 'Strict');
    const hours = (cookie.expires - Date.now() / 1000) / 3600;
    assert.ok(hours > 7.9 && hours <= 8, `duración ${hours}`);
  });
  test('JavaScript no puede leer la cookie', async () => {
    await login();
    assert.equal(await page.evaluate(() => document.cookie), '');
  });
  test('La sesión sigue activa al recargar y en otra pestaña', async () => {
    await login();
    await page.reload();
    assert.equal(pathname(), '/');
    const second = await context.newPage();
    await second.goto(`${BASE}/`);
    assert.equal(new URL(second.url()).pathname, '/');
    await second.close();
  });
  test('La sesión no pasa a otro navegador', async () => {
    await login();
    const other = await browser.createBrowserContext();
    const tab = await other.newPage();
    await tab.goto(`${BASE}/`);
    assert.equal(new URL(tab.url()).pathname, '/login');
    await other.close();
  });
  test('El bloqueo por intentos se ve en el navegador', async () => {
    await page.goto(`${BASE}/login`);
    for (let attempt = 1; attempt <= 5; attempt += 1) await submit(EMAIL, 'incorrecta');
    assert.match(await page.$eval('[role=alert]', (item) => item.textContent), /Demasiados intentos/);
    const response = await submit(EMAIL, PASSWORD);
    assert.equal(response.status(), 429);
    assert.equal(await sessionCookie(), undefined);
  });
});

describe('Cierre de sesión', () => {
  test('Cierra, envía Origin real y vuelve al inicio de sesión', async () => {
    await login();
    posts.length = 0;
    await logout();
    assert.equal(posts[0].origin, BASE);
    assert.equal(pathname(), '/login');
    assert.equal(await sessionCookie(), undefined);
  });
  test('Después de salir no se puede volver a entrar sin autenticarse', async () => {
    await login();
    await logout();
    await page.goto(`${BASE}/`);
    assert.equal(pathname(), '/login');
    assert.equal(await apiStatus(), 401);
  });
  test('El botón Atrás consulta al servidor y no deja datos privados a la vista', async () => {
    await login();
    await logout();
    const responses = [];
    page.on('response', (response) => responses.push(`${response.status()} ${new URL(response.url()).pathname}`));
    await page.goBack({ waitUntil: 'load' });

    // Si Chrome restaura la página de su memoria, la recarga ocurre después: se espera el login real
    await page.waitForSelector('input[name=password]', { timeout: RELOAD_WAIT_MS });
    assert.equal(pathname(), '/login');
    assert.ok(responses.includes('303 /'), `el servidor no fue consultado: ${responses.join(', ')}`);
    const visible = await page.$eval('body', (item) => item.innerText);
    assert.ok(!visible.includes(EMAIL), 'quedó visible el email');
    assert.equal(await page.$('form[action="/logout"]'), null);
  });
  test('Restaurar la cookie vieja no reabre la sesión', async () => {
    await login();
    const stolen = await sessionCookie();
    await logout();
    await context.setCookie({ name: stolen.name, value: stolen.value, domain: stolen.domain, path: '/', secure: true, httpOnly: true, sameSite: 'Strict' });
    await page.goto(`${BASE}/`);
    assert.equal(pathname(), '/login');
  });
});

describe('Productos', () => {
  test('Crea y edita un producto desde los formularios', async () => {
    sql("INSERT OR IGNORE INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías')");
    sql('DELETE FROM products');
    await login();
    await page.goto(`${BASE}/products/new`);
    await page.type('input[name=name]', 'Guía de fuerza');
    await page.type('input[name=price]', '12.500,50');
    await page.select('select[name=category_id]', 'guias');
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('.product-form button')]);
    assert.match(pathname(), /^\/products\/[0-9a-f-]{36}$/);
    assert.ok((await page.content()).includes('Cambios guardados.'));
    assert.equal(posts.at(-1).origin, BASE);

    await page.click('input[name=name]', { count: 3 });
    await page.keyboard.type('Guía de fuerza avanzada');
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('.product-form button')]);
    assert.equal(await page.$eval('input[name=name]', (input) => input.value), 'Guía de fuerza avanzada');
    assert.equal(await page.$eval('input[name=price]', (input) => input.value), '12500,50');
    await page.goto(`${BASE}/products`);
    assert.ok((await page.content()).includes('Guía de fuerza avanzada'));
  });
  test('Archiva con confirmación y restaura desde los botones', async () => {
    sql("INSERT OR IGNORE INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías')");
    sql("DELETE FROM products; INSERT INTO products (id, slug, name, category_id) VALUES ('archivable', 'archivable', 'Guía archivable', 'guias')");
    await login();
    await page.goto(`${BASE}/products/archivable`);
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('a[href="/products/archivable/archive"]')]);
    assert.equal(pathname(), '/products/archivable/archive');
    assert.ok((await page.content()).includes('¿Archivar «Guía archivable»?'));

    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('.confirm button')]);
    assert.equal(pathname(), '/products/archivable');
    const archived = await page.content();
    assert.ok(archived.includes('Producto archivado.'));
    assert.ok(archived.includes('<fieldset disabled="">'));
    assert.equal(posts.at(-1).origin, BASE);

    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('form[action="/products/archivable/restore"] button')]);
    const restored = await page.content();
    assert.ok(restored.includes('Producto restaurado.'));
    assert.ok(restored.includes('<span class="state draft">Borrador</span>'));
    assert.ok(!restored.includes('<fieldset disabled'));
  });
  // La vista previa tiene que cargarse de verdad: lo sirve el panel y lo permite su política de contenido
  test('Sube una portada desde el botón de archivo y se ve la vista previa', async () => {
    sql("INSERT OR IGNORE INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías')");
    sql("DELETE FROM products; INSERT INTO products (id, slug, name, category_id) VALUES ('con-portada', 'con-portada', 'Guía con portada', 'guias')");
    const file = path.join(harness.stateDir, 'portada.png');
    writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    await login();
    await page.goto(`${BASE}/products/con-portada`);
    await (await page.$('input[name=cover]')).uploadFile(file);
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('.cover-form button')]);
    assert.equal(pathname(), '/products/con-portada');
    assert.ok((await page.content()).includes('Portada guardada.'));
    assert.equal(posts.at(-1).origin, BASE);
    assert.equal(await page.$eval('.cover.large img', (img) => img.complete && img.naturalWidth), 1);
  });
  // La subida la hace el script del panel: tiene que poder enviar el archivo con la política de contenido
  test('Sube un PDF desde el panel, muestra el error de un archivo inválido y lista la versión', async () => {
    sql("INSERT OR IGNORE INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías')");
    sql("DELETE FROM product_files; DELETE FROM products; INSERT INTO products (id, slug, name, category_id) VALUES ('con-pdf', 'con-pdf', 'Guía con PDF', 'guias')");
    const wrong = path.join(harness.stateDir, 'notas.txt');
    const pdf = path.join(harness.stateDir, 'guia.pdf');
    writeFileSync(wrong, 'no es un PDF');
    writeFileSync(pdf, '%PDF-1.4\n%prueba\n%%EOF\n');
    await login();
    await page.goto(`${BASE}/products/con-pdf`);
    await (await page.$('input[name=pdf]')).uploadFile(wrong);
    await page.click('.pdf-form button');
    await page.waitForFunction(() => document.querySelector('.pdf-status').textContent.includes('extensión .pdf'));
    assert.equal(pathname(), '/products/con-pdf');
    await (await page.$('input[name=pdf]')).uploadFile(pdf);
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('.pdf-form button')]);
    assert.equal(pathname(), '/products/con-pdf');
    const html = await page.content();
    assert.ok(html.includes('PDF guardado.'));
    assert.ok(html.includes('<strong>Versión 1</strong> <span class="state published">Actual</span>'));
    // Puppeteer no muestra el Origin de un fetch; el panel lo exige, así que aceptarlo prueba que llegó
    assert.equal(posts.at(-1).url, `${BASE}/products/con-pdf/pdf`);
  });
});

describe('Política de contenido', () => {
  test('Un script agregado sin nonce no se ejecuta', async () => {
    await page.goto(`${BASE}/login`);
    const executed = await page.evaluate(async () => {
      const script = document.createElement('script');
      script.textContent = 'window.__inyectado = true';
      document.body.append(script);
      await new Promise((resolve) => setTimeout(resolve, 100));
      return window.__inyectado === true;
    });
    assert.equal(executed, false);
  });
});

describe('Otro sitio', () => {
  // Tiene token CSRF válido a propósito: así solo la validación de origen puede frenarlo
  test('Un formulario ajeno no puede cerrar la sesión, ni con un token válido', async () => {
    await login();
    const csrf = await page.$eval('input[name=csrf]', (item) => item.value);
    const evil = await context.newPage();
    await evil.goto(`http://127.0.0.1:${ATTACKER_PORT}/?csrf=${csrf}`);
    const [response] = await Promise.all([evil.waitForNavigation({ waitUntil: 'load' }), evil.$eval('#f', (form) => form.submit())]);
    assert.equal(response.status(), 403);
    await evil.close();
    await page.reload();
    assert.equal(pathname(), '/');
  });
  test('Una página ajena no puede leer la sesión', async () => {
    await login();
    const evil = await context.newPage();
    await evil.goto(`http://127.0.0.1:${ATTACKER_PORT}/`);
    const result = await evil.evaluate(async (url) => {
      try { return await (await fetch(url, { credentials: 'include' })).text(); } catch { return 'bloqueado'; }
    }, `${BASE}/api/session`);
    assert.equal(result, 'bloqueado');
    await evil.close();
  });
  test('El panel no se puede incrustar en otro sitio', async () => {
    await login();
    const evil = await context.newPage();
    await evil.goto(`http://127.0.0.1:${ATTACKER_PORT}/`);
    await evil.evaluate((url) => new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.src = url;
      frame.onload = resolve;
      document.body.append(frame);
      setTimeout(resolve, 1500);
    }), `${BASE}/`);
    const frame = evil.frames().find((item) => item !== evil.mainFrame());
    const visible = frame ? await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '') : '';
    assert.ok(!visible.includes(EMAIL));
    await evil.close();
  });
});
