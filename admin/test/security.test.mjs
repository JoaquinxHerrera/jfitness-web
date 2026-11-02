// Pruebas de seguridad del panel contra un Worker real (workerd), con datos y secretos de prueba
// aislados. No lee admin/.dev.vars ni toca la base local de trabajo.
// Arranque, límites de tiempo, registro y limpieza: ver harness.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createHarness, root } from './harness.mjs';
import { hashPassword, randomHex, sha256, sign } from '../src/crypto.ts';
import { PUBLIC_ROUTES, protectedRoutes } from '../src/routes.ts';
import { handleRequest } from '../src/index.ts';

const PORT = 48731;
const BASE = `http://127.0.0.1:${PORT}`;
const EMAIL = 'prueba@example.com';
const PASSWORD = randomHex(16);
const SECRET = randomHex();
const SALT = randomHex(16);
const SESSION = '__Host-jf_admin';
const LOGIN = '__Host-jf_login';
const harness = createHarness({ suite: 'seguridad', port: PORT, inspectorPort: 48732 });

const sql = (command) => harness.wrangler('d1', 'execute', 'jfitness', '--command', command);
const rows = (command) => {
  const out = sql(command);
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
};

const startServer = (vars) => harness.startServer(vars);

const req = (url, options = {}) => fetch(`${BASE}${url}`, { redirect: 'manual', ...options });
const cookieValue = (response, name) => {
  const line = response.headers.getSetCookie().find((item) => item.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).split(';')[0] : null;
};

async function loginForm() {
  const response = await req('/login');
  const html = await response.text();
  return { cookie: cookieValue(response, LOGIN), csrf: html.match(/name="csrf" value="([0-9a-f]+)"/)[1] };
}

async function attempt(email, password, overrides = {}) {
  const form = await loginForm();
  return req('/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `${LOGIN}=${form.cookie}`, ...overrides.headers },
    body: new URLSearchParams({ csrf: overrides.csrf ?? form.csrf, email, password }),
  });
}

async function login() {
  const response = await attempt(EMAIL, PASSWORD);
  assert.equal(response.status, 303);
  return { response, cookie: `${SESSION}=${cookieValue(response, SESSION)}` };
}

const csrfOf = async (cookie) => (await (await req('/', { headers: { cookie } })).text()).match(/name="csrf" value="([0-9a-f]+)"/)[1];
const resetAttempts = () => sql('DELETE FROM admin_login_attempts');

// Pide con un encabezado Host arbitrario (fetch no lo permite)
const rawRequest = (host, pathname = '/login') =>
  new Promise((resolve, reject) => {
    const call = http.request({ host: '127.0.0.1', port: PORT, path: pathname, headers: { host } }, (response) => { response.resume(); resolve(response.statusCode); });
    call.on('error', reject);
    call.end();
  });

const validVars = async () => ({
  AUTH_MODE: 'local',
  LOCAL_DEV_MARKER: 'jfitness-local-only',
  ADMIN_EMAIL: EMAIL,
  ADMIN_PASSWORD_SALT: SALT,
  ADMIN_PASSWORD_HASH: await hashPassword(PASSWORD, SALT),
  SESSION_SECRET: SECRET,
});

before(async () => {
  await harness.prepare();
  await startServer(await validVars());
}, { timeout: 120000 });

after(() => harness.close());

describe('Rutas sin sesión', () => {
  for (const [method, url] of [['GET', '/'], ['GET', '/products'], ['GET', '/orders'], ['GET', '/settings'], ['GET', '/.dev.vars'], ['GET', '/cualquier/ruta/inventada']]) {
    test(`${method} ${url} no entrega contenido`, async () => {
      const response = await req(url);
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/login');
      assert.equal(await response.text(), '');
    });
  }
  for (const url of ['/api/session', '/api/products', '/api/upload', '/api/inventada']) {
    test(`API ${url} rechazada`, async () => assert.equal((await req(url)).status, 401));
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    test(`${method} a una API rechazado aun desde el mismo origen`, async () => {
      assert.equal((await req('/api/products', { method, headers: { origin: BASE } })).status, 401);
    });
  }
  test('Subida de archivo sin sesión rechazada', async () => {
    const body = new FormData();
    body.append('file', new Blob(['%PDF-1.7']), 'a.pdf');
    assert.equal((await req('/api/upload', { method: 'POST', headers: { origin: BASE }, body })).status, 401);
  });
  test('Una ruta real responde igual que una inexistente: no revela qué existe', async () => {
    const [real, fake] = await Promise.all([req('/api/session'), req('/api/inexistente')]);
    assert.equal(real.status, fake.status);
    assert.equal(await real.text(), await fake.text());
  });
});

describe('Inicio de sesión', () => {
  test('Credenciales correctas dan una cookie segura de 8 horas', async () => {
    await resetAttempts();
    const { response } = await login();
    const line = response.headers.getSetCookie().find((item) => item.startsWith(SESSION));
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=28800']) assert.ok(line.includes(flag), flag);
    assert.ok(!/Domain=/i.test(line));
  });
  test('Con sesión se accede al panel y a la API', async () => {
    const { cookie } = await login();
    assert.equal((await req('/', { headers: { cookie } })).status, 200);
    const session = await (await req('/api/session', { headers: { cookie } })).json();
    assert.equal(session.email, EMAIL);
    const hours = (session.expiresAt - Date.now()) / 3_600_000;
    assert.ok(hours > 7.99 && hours <= 8, `duración ${hours}`);
  });
  test('Contraseña incorrecta: mismo mensaje que email incorrecto', async () => {
    await resetAttempts();
    const badPassword = await attempt(EMAIL, 'incorrecta');
    const badEmail = await attempt('otro@example.com', PASSWORD);
    assert.equal(badPassword.status, 401);
    assert.equal(badEmail.status, 401);
    const message = (html) => html.match(/role="alert">([^<]+)/)[1];
    assert.equal(message(await badPassword.text()), message(await badEmail.text()));
    await resetAttempts();
  });
  test('El email no distingue mayúsculas', async () => {
    assert.equal((await attempt(EMAIL.toUpperCase(), PASSWORD)).status, 303);
  });
  test('La contraseña no se guarda: ni en la base ni en el registro', async () => {
    await login();
    assert.ok(!sql('SELECT * FROM admin_audit_log').includes(PASSWORD));
    assert.ok(!sql('SELECT * FROM admin_sessions').includes(PASSWORD));
  });
});

describe('Cookie de sesión', () => {
  const tamper = (value) => value.slice(0, -1) + (value.endsWith('a') ? 'b' : 'a');
  test('Firma alterada rechazada', async () => {
    const { cookie } = await login();
    assert.equal((await req('/api/session', { headers: { cookie: tamper(cookie) } })).status, 401);
  });
  test('Token alterado rechazado', async () => {
    const { cookie } = await login();
    const value = cookie.split('=')[1];
    assert.equal((await req('/api/session', { headers: { cookie: `${SESSION}=${randomHex()}.${value.split('.')[1]}` } })).status, 401);
  });
  test('Firmada con otra clave rechazada', async () => {
    const token = randomHex();
    await sql(`INSERT INTO admin_sessions VALUES ('${await sha256(token)}', '${EMAIL}', 'x', 0, ${Date.now() + 100000})`);
    const cookie = `${SESSION}=${token}.${await sign(randomHex(), token)}`;
    assert.equal((await req('/api/session', { headers: { cookie } })).status, 401);
  });
  test('Firma válida sin sesión en la base rechazada', async () => {
    const token = randomHex();
    const cookie = `${SESSION}=${token}.${await sign(SECRET, token)}`;
    assert.equal((await req('/api/session', { headers: { cookie } })).status, 401);
  });
  test('Vencida rechazada', async () => {
    const token = randomHex();
    await sql(`INSERT INTO admin_sessions VALUES ('${await sha256(token)}', '${EMAIL}', 'x', 0, ${Date.now() - 1000})`);
    const cookie = `${SESSION}=${token}.${await sign(SECRET, token)}`;
    assert.equal((await req('/api/session', { headers: { cookie } })).status, 401);
  });
  test('De otro usuario rechazada', async () => {
    const token = randomHex();
    await sql(`INSERT INTO admin_sessions VALUES ('${await sha256(token)}', 'otro@example.com', 'x', 0, ${Date.now() + 100000})`);
    const cookie = `${SESSION}=${token}.${await sign(SECRET, token)}`;
    assert.equal((await req('/api/session', { headers: { cookie } })).status, 401);
  });
  test('Cerrar sesión la invalida aunque se reutilice la cookie', async () => {
    const { cookie } = await login();
    const csrf = await csrfOf(cookie);
    const response = await req('/logout', {
      method: 'POST',
      headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf }),
    });
    assert.equal(response.status, 303);
    assert.equal(cookieValue(response, SESSION), '');
    assert.equal((await req('/api/session', { headers: { cookie } })).status, 401);
  });
  test('En la base solo queda el hash de la sesión', async () => {
    const { cookie } = await login();
    assert.ok(!sql('SELECT token_hash FROM admin_sessions').includes(cookie.split('=')[1].split('.')[0]));
  });
});

describe('CSRF y origen', () => {
  const post = (cookie, headers = {}, body) => req('/logout', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body,
  });
  test('Escritura sin token rechazada', async () => {
    const { cookie } = await login();
    assert.equal((await post(cookie, { origin: BASE })).status, 403);
    assert.equal((await req('/api/session', { headers: { cookie } })).status, 200);
  });
  test('Token incorrecto rechazado', async () => {
    const { cookie } = await login();
    assert.equal((await post(cookie, { origin: BASE }, new URLSearchParams({ csrf: randomHex() }))).status, 403);
  });
  test('Token de otra sesión rechazado', async () => {
    const first = await login();
    const second = await login();
    assert.equal((await post(first.cookie, { origin: BASE }, new URLSearchParams({ csrf: await csrfOf(second.cookie) }))).status, 403);
  });
  test('Token válido desde otro origen rechazado', async () => {
    const { cookie } = await login();
    assert.equal((await post(cookie, { origin: 'https://atacante.example' }, new URLSearchParams({ csrf: await csrfOf(cookie) }))).status, 403);
  });
  test('Sin encabezado Origin rechazado', async () => {
    const { cookie } = await login();
    assert.equal((await post(cookie, {}, new URLSearchParams({ csrf: await csrfOf(cookie) }))).status, 403);
  });
  test('Inicio de sesión sin token rechazado', async () => {
    assert.equal((await attempt(EMAIL, PASSWORD, { csrf: randomHex() })).status, 403);
  });
  test('Inicio de sesión desde otro origen rechazado', async () => {
    assert.equal((await attempt(EMAIL, PASSWORD, { headers: { origin: 'https://atacante.example' } })).status, 403);
  });
});

describe('Bloqueo por intentos fallidos', () => {
  test('El quinto fallo bloquea, incluso con la contraseña correcta', async () => {
    await resetAttempts();
    for (let count = 1; count <= 4; count += 1) assert.equal((await attempt(EMAIL, 'mal')).status, 401, `intento ${count}`);
    assert.equal((await attempt(EMAIL, 'mal')).status, 429);
    assert.equal((await attempt(EMAIL, PASSWORD)).status, 429);
    const [row] = rows('SELECT locked_until FROM admin_login_attempts');
    const minutes = (row.locked_until - Date.now()) / 60000;
    assert.ok(minutes > 14 && minutes <= 15, `minutos ${minutes}`);
  });
  test('Al vencer el bloqueo se puede volver a entrar', async () => {
    sql(`UPDATE admin_login_attempts SET locked_until = ${Date.now() - 1000}`);
    assert.equal((await attempt(EMAIL, PASSWORD)).status, 303);
  });
  test('Un ingreso correcto reinicia el contador', async () => {
    await resetAttempts();
    for (let count = 0; count < 4; count += 1) await attempt(EMAIL, 'mal');
    assert.equal((await attempt(EMAIL, PASSWORD)).status, 303);
    assert.equal((await attempt(EMAIL, 'mal')).status, 401);
    await resetAttempts();
  });
});

describe('Registro de acciones', () => {
  test('Queda constancia de ingresos, fallos, bloqueos, salidas y CSRF', async () => {
    const actions = rows('SELECT DISTINCT action FROM admin_audit_log').map((row) => row.action);
    for (const action of ['login_exitoso', 'login_fallido', 'bloqueo_activado', 'login_bloqueado', 'logout', 'csrf_rechazado', 'login_csrf_rechazado']) {
      assert.ok(actions.includes(action), action);
    }
  });
});

describe('Encabezados', () => {
  for (const url of ['/login', '/', '/api/session']) {
    test(`${url} no se indexa ni se guarda en caché`, async () => {
      const response = await req(url);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.ok(response.headers.get('x-robots-tag').includes('noindex'));
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('referrer-policy'), 'same-origin');
      assert.ok(response.headers.get('content-security-policy').includes("default-src 'none'"));
    });
  }
});

describe('Política de scripts', () => {
  const policyNonce = (response) => response.headers.get('content-security-policy').match(/script-src 'nonce-([0-9a-f]{32})';/)?.[1];

  test('Solo admite scripts con nonce: sin unsafe-inline ni unsafe-eval', async () => {
    const policy = (await req('/login')).headers.get('content-security-policy');
    assert.match(policy, /script-src 'nonce-[0-9a-f]{32}';/);
    assert.ok(!policy.includes('unsafe'), policy);
    assert.ok(!/script-src[^;]*(\*|https?:|'self')/.test(policy), policy);
  });
  test('El nonce es distinto en cada solicitud', async () => {
    const nonces = await Promise.all(Array.from({ length: 5 }, async () => policyNonce(await req('/login'))));
    assert.equal(new Set(nonces).size, 5);
  });
  test('El script de la página usa el nonce de esa respuesta', async () => {
    const response = await req('/login');
    const html = await response.text();
    assert.deepEqual(html.match(/<script[^>]*>/g), [`<script nonce="${policyNonce(response)}">`]);
  });
  test('Las páginas privadas se recargan si Chrome las restaura', async () => {
    await resetAttempts();
    const { cookie } = await login();
    const response = await req('/', { headers: { cookie } });
    const html = await response.text();
    assert.ok(html.includes(`<script nonce="${policyNonce(response)}">`));
    assert.match(html, /addEventListener\('pageshow',\(event\)=>\{if\(event\.persisted\)location\.reload\(\)\}\)/);
  });
});

describe('Restricción a 127.0.0.1', () => {
  for (const host of ['localhost:48731', 'admin.jfitness.workers.dev', 'evil.example', '192.168.0.10:48731']) {
    test(`Host ${host} rechazado`, async () => assert.equal(await rawRequest(host), 403));
  }
  test('Solo escucha en 127.0.0.1', async () => {
    const output = execFileSync(process.platform === 'win32' ? 'netstat' : 'ss', process.platform === 'win32' ? ['-an'] : ['-ltn'], { encoding: 'utf8' });
    const lines = output.split('\n').filter((line) => line.includes(`:${PORT}`) && /LISTEN/i.test(line));
    assert.ok(lines.length > 0);
    for (const line of lines) assert.ok(line.includes(`127.0.0.1:${PORT}`), line);
  });
});

describe('Lista cerrada de rutas públicas', () => {
  test('Solo /login es público', () => assert.deepEqual(PUBLIC_ROUTES, ['GET /login', 'POST /login']));
  test('Todas las rutas registradas exigen sesión', async () => {
    for (const route of protectedRoutes) {
      const status = route.method === 'GET'
        ? (await req(route.path)).status
        : (await req(route.path, { method: route.method, headers: { origin: BASE } })).status;
      assert.ok(status === 303 || status === 401, `${route.method} ${route.path}: ${status}`);
    }
  });
  test('Una ruta nueva queda protegida sin hacer nada especial', async () => {
    let reached = false;
    const added = { method: 'GET', path: '/api/ruta-nueva', handler: () => { reached = true; return new Response('secreto'); } };
    const env = {
      ...(await validVars()),
      DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
    };
    const request = new Request('http://127.0.0.1:4322/api/ruta-nueva', { headers: { host: '127.0.0.1:4322' } });
    const response = await handleRequest(request, env, [...protectedRoutes, added], 'nonce');
    assert.equal(response.status, 401);
    assert.equal(reached, false);
  });
});

describe('Configuración incompleta o de producción', () => {
  const cases = [
    ['sin modo', { AUTH_MODE: undefined }],
    ['modo de producción sin Access', { AUTH_MODE: 'access' }],
    ['modo desconocido', { AUTH_MODE: 'abierto' }],
    ['sin marcador de desarrollo', { LOCAL_DEV_MARKER: undefined }],
    ['marcador incorrecto', { LOCAL_DEV_MARKER: 'otro' }],
    ['sin email autorizado', { ADMIN_EMAIL: undefined }],
    ['sin hash de contraseña', { ADMIN_PASSWORD_HASH: undefined }],
    ['sin clave de sesión', { SESSION_SECRET: undefined }],
  ];
  for (const [name, change] of cases) {
    test(`${name}: el panel no abre`, async () => {
      const vars = { ...(await validVars()), ...change };
      const env = { ...vars, DB: {} };
      for (const pathname of ['/login', '/', '/api/session']) {
        const request = new Request(`http://127.0.0.1:4322${pathname}`, { headers: { host: '127.0.0.1:4322' } });
        assert.equal((await handleRequest(request, env, protectedRoutes, 'n')).status, 403, pathname);
      }
    });
  }
  test('Producción simulada: Worker real sin .dev.vars rechaza todo', async () => {
    await startServer({ AUTH_MODE: 'access' });
    for (const url of ['/login', '/', '/api/session', '/inventada']) assert.equal((await req(url)).status, 403, url);
    assert.equal((await req('/login', { method: 'POST', headers: { origin: BASE } })).status, 403);
    await startServer(await validVars());
  }, { timeout: 90000 });
  test('Cookie válida deja de servir si cambia el email autorizado', async () => {
    await resetAttempts();
    const { cookie } = await login();
    await startServer({ ...(await validVars()), ADMIN_EMAIL: 'nuevo@example.com' });
    assert.equal((await req('/api/session', { headers: { cookie } })).status, 401);
    await startServer(await validVars());
  }, { timeout: 90000 });
});

describe('Separación de la tienda y de Git', () => {
  const walk = (dir) => readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
  test('La tienda no importa código del panel', () => {
    const files = walk(path.join(root, 'src')).filter((file) => /\.(ts|astro|mjs)$/.test(file));
    for (const file of files) assert.ok(!/from ['"][^'"]*admin\//.test(readFileSync(file, 'utf8')), file);
  });
  test('La tienda compilada no contiene el panel', () => {
    const dist = path.join(root, 'dist');
    assert.ok(existsSync(dist), 'falta compilar la tienda');
    const text = walk(dist).filter((file) => /\.(mjs|js|html|json)$/.test(file)).map((file) => readFileSync(file, 'utf8')).join('');
    for (const word of ['ADMIN_PASSWORD_HASH', 'SESSION_SECRET', 'jf_admin', 'jfitness-local-only']) assert.ok(!text.includes(word), word);
  });
  test('.dev.vars y los datos locales están excluidos de Git', () => {
    for (const file of ['admin/.dev.vars', '.dev.vars', '.dev.vars.local', '.test-state/x', '.wrangler/x', 'admin/.wrangler/x']) {
      assert.equal(execFileSync('git', ['check-ignore', file], { cwd: root, encoding: 'utf8' }).trim().replaceAll('\\', '/'), file);
    }
  });
  test('Ningún .dev.vars está versionado', () => {
    assert.equal(execFileSync('git', ['ls-files', '*.dev.vars*'], { cwd: root, encoding: 'utf8' }).trim(), '');
  });
});
