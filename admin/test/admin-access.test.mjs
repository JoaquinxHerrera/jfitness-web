// Pruebas de la etapa E1 sin Worker: Cloudflare Access en el panel. Validación completa del token
// (firma, clave, emisor, audiencia, vencimiento, nbf, iat, tipo, email permitido, dirección) y el panel
// entero (handleRequest) en modo Access sobre SQLite en memoria con las migraciones reales. Claves y
// tokens generados en cada corrida; ninguna conexión fuera de 127.0.0.1.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { accessConfig, clearAccessKeys, verifyAccess } from '../src/access.ts';
import { handleRequest } from '../src/index.ts';
import { protectedRoutes } from '../src/routes.ts';
import { accessEnv, AUD, HOST, newKey, startAccess, TEAM, token } from './access-mock.mjs';
import { memoryD1 } from './d1-memory.mjs';

const KEY = newKey('clave-1');
const OTHER = newKey('clave-2');
let access;
let store;
let env;

before(async () => { access = await startAccess([KEY]); });
after(async () => { await access.close(); });
beforeEach(() => {
  clearAccessKeys();
  access.state.keys = [KEY];
  access.state.mode = 'ok';
  access.state.requests = 0;
  store = memoryD1();
  env = accessEnv(store.d1, access.certsUrl);
});

// Como en Cloudflare, una escritura llega con su Content-Length (un Request de Node no lo agrega solo)
const request = (path, { jwt, method = 'GET', headers = {}, body, host = HOST } = {}) => new Request(`https://${host}${path}`, {
  method, body, redirect: 'manual',
  headers: { host, ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {}), ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}), ...headers },
});
const call = (req) => handleRequest(req, env, protectedRoutes, 'nonce');
const config = () => accessConfig(env);
const check = (req, options) => verifyAccess(req, config(), options);
const quiet = async (fn) => { const original = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = original; } };

describe('Configuración de Access', () => {
  test('Completa: dominio del equipo, AUD, dirección y emails permitidos (en minúsculas)', () => {
    const result = accessConfig(accessEnv(null, access.certsUrl, { ADMIN_ACCESS_EMAILS: ' Admin@Example.com , otro@example.com ' }));
    assert.equal(result.teamDomain, TEAM);
    assert.equal(result.audience, AUD);
    assert.equal(result.host, HOST);
    assert.deepEqual([...result.emails], ['admin@example.com', 'otro@example.com']);
    assert.equal(result.certsUrl, access.certsUrl);
    // Sin la dirección local de pruebas, las claves salen del dominio del equipo
    assert.equal(accessConfig(accessEnv(null, undefined)).certsUrl, `${TEAM}/cdn-cgi/access/certs`);
    assert.equal(accessConfig(accessEnv(null, 'https://otro.example/certs')).certsUrl, `${TEAM}/cdn-cgi/access/certs`);
  });

  test('Incompleta o con otra forma: null (el panel no responde nada)', () => {
    for (const change of [
      { AUTH_MODE: 'local' }, { AUTH_MODE: undefined }, { ACCESS_TEAM_DOMAIN: undefined }, { ACCESS_TEAM_DOMAIN: 'http://equipo.cloudflareaccess.com' },
      { ACCESS_TEAM_DOMAIN: 'https://equipo.otro.com' }, { ACCESS_AUD: undefined }, { ACCESS_AUD: 'corto' }, { ADMIN_HOST: undefined }, { ADMIN_HOST: 'con espacio' },
      { ADMIN_ACCESS_EMAILS: undefined }, { ADMIN_ACCESS_EMAILS: ' , ' }, { ADMIN_ACCESS_EMAILS: 'no-es-email' }, { SESSION_SECRET: undefined },
    ]) assert.equal(accessConfig(accessEnv(null, access.certsUrl, change)), null, JSON.stringify(change));
  });
});

describe('Validación del token', () => {
  test('Un token válido de un email permitido pasa; el email se compara sin mayúsculas', async () => {
    assert.deepEqual(await check(request('/', { jwt: token(KEY) })), { ok: true, email: 'admin@example.com' });
    assert.deepEqual(await check(request('/', { jwt: token(KEY, { claims: { email: 'ADMIN@example.com' } }) })), { ok: true, email: 'admin@example.com' });
    // aud también puede venir como texto
    assert.equal((await check(request('/', { jwt: token(KEY, { claims: { aud: AUD } }) }))).ok, true);
  });

  test('Cada falla rechaza, con su motivo', async () => {
    const now = Date.now();
    const seconds = Math.floor(now / 1000);
    const cases = [
      ['sin token', request('/')],
      ['forma', request('/', { jwt: 'a.b' })],
      ['token inválido', request('/', { jwt: 'no.es.jwt' })],
      ['algoritmo', request('/', { jwt: token(KEY, { header: { alg: 'HS256' } }) })],
      ['algoritmo', request('/', { jwt: token(KEY, { header: { alg: 'none' } }) })],
      ['algoritmo', request('/', { jwt: token(KEY, { header: { kid: undefined } }) })],
      ['clave desconocida', request('/', { jwt: token(OTHER) })],
      ['firma', request('/', { jwt: token(KEY, { signWith: OTHER }) })],
      ['emisor', request('/', { jwt: token(KEY, { claims: { iss: 'https://otro.cloudflareaccess.com' } }) })],
      ['emisor', request('/', { jwt: token(KEY, { claims: { iss: undefined } }) })],
      ['audiencia', request('/', { jwt: token(KEY, { claims: { aud: ['otra'] } }) })],
      ['audiencia', request('/', { jwt: token(KEY, { claims: { aud: undefined } }) })],
      ['vencido', request('/', { jwt: token(KEY, { claims: { exp: seconds - 1 } }) })],
      ['vencido', request('/', { jwt: token(KEY, { claims: { exp: undefined } }) })],
      ['todavía no vale', request('/', { jwt: token(KEY, { claims: { nbf: seconds + 60 } }) })],
      ['emitido en el futuro', request('/', { jwt: token(KEY, { claims: { iat: seconds + 60 } }) })],
      ['tipo', request('/', { jwt: token(KEY, { claims: { type: 'org' } }) })],
      ['email no permitido', request('/', { jwt: token(KEY, { claims: { email: 'intruso@example.com' } }) })],
      ['email no permitido', request('/', { jwt: token(KEY, { claims: { email: undefined } }) })],
      ['dirección', request('/', { jwt: token(KEY), host: 'otro.workers.dev' })],
      ['dirección', new Request(`https://${HOST}/`, { headers: { host: 'otro.workers.dev', 'cf-access-jwt-assertion': token(KEY) } })],
      ['sin token', request('/', { jwt: 'x'.repeat(9000) })],
    ];
    for (const [reason, req] of cases) assert.deepEqual(await check(req, { now }), { ok: false, reason }, reason);
  });

  test('Claves: se piden una vez y se guardan; ante un kid desconocido se vuelven a pedir como mucho una vez por minuto; si no responden, se rechaza', async () => {
    const now = Date.now();
    for (let index = 0; index < 3; index += 1) assert.equal((await check(request('/', { jwt: token(KEY, { now }) }), { now })).ok, true);
    assert.equal(access.state.requests, 1);
    // Rotación: aparece una clave nueva. El primer token con ese kid provoca un pedido; los siguientes del
    // mismo minuto no
    assert.equal((await check(request('/', { jwt: token(OTHER, { now }) }), { now: now + 61_000 })).reason, 'clave desconocida');
    assert.equal(access.state.requests, 2);
    access.state.keys = [KEY, OTHER];
    assert.equal((await check(request('/', { jwt: token(OTHER, { now }) }), { now: now + 62_000 })).reason, 'clave desconocida');
    assert.equal(access.state.requests, 2);
    assert.equal((await check(request('/', { jwt: token(OTHER, { now: now + 125_000 }) }), { now: now + 125_000 })).ok, true);
    assert.equal(access.state.requests, 3);
    // Sin claves disponibles: rechazo
    clearAccessKeys();
    access.state.mode = 'error';
    assert.deepEqual(await check(request('/', { jwt: token(KEY) })), { ok: false, reason: 'token inválido' });
  });
});

describe('Panel en modo Access', () => {
  const cookieOf = (response) => response.headers.getSetCookie().find((line) => line.startsWith('__Host-jf_admin='))?.split(';')[0];

  test('Sin token válido nada responde (403), ni siquiera /login ni una ruta inexistente', async () => {
    for (const [path, jwt] of [['/', undefined], ['/login', undefined], ['/no-existe', undefined], ['/orders', token(KEY, { claims: { email: 'intruso@example.com' } })]]) {
      const response = await quiet(() => call(request(path, { jwt })));
      assert.equal(response.status, 403, path);
    }
    // Configuración incompleta: 403 aunque el token sea válido
    env = accessEnv(store.d1, access.certsUrl, { ACCESS_AUD: undefined });
    assert.equal((await call(request('/', { jwt: token(KEY) }))).status, 403);
  });

  test('Con un token válido se crea la sesión del email de Access y se vuelve a la página pedida; no hay formulario de contraseña', async () => {
    const jwt = token(KEY);
    const first = await call(request('/orders?estado=paid', { jwt }));
    assert.equal(first.status, 303);
    assert.equal(first.headers.get('location'), '/orders?estado=paid');
    const cookie = cookieOf(first);
    assert.ok(cookie);
    assert.deepEqual(store.rows('SELECT email FROM admin_sessions'), [{ email: 'admin@example.com' }]);
    assert.deepEqual(store.rows("SELECT actor, action FROM admin_audit_log"), [{ actor: 'admin@example.com', action: 'login_access' }]);
    const page = await call(request('/', { jwt, headers: { cookie } }));
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Sesión iniciada como admin@example\.com/);
    // /login lleva al inicio; enviar una contraseña no existe
    assert.equal((await call(request('/login', { jwt, headers: { cookie } }))).headers.get('location'), '/');
    const login = await call(request('/login', { jwt, method: 'POST', headers: { cookie, origin: `https://${HOST}`, 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a&password=b' }));
    assert.equal(login.status, 404);
  });

  test('La sesión vale solo para el email del token: con otro email permitido se crea otra; sin token, la cookie sola no sirve', async () => {
    env = accessEnv(store.d1, access.certsUrl, { ADMIN_ACCESS_EMAILS: 'admin@example.com,otro@example.com' });
    const cookie = cookieOf(await call(request('/', { jwt: token(KEY) })));
    const other = await call(request('/', { jwt: token(KEY, { claims: { email: 'otro@example.com' } }), headers: { cookie } }));
    assert.equal(other.status, 303);
    assert.notEqual(cookieOf(other), cookie);
    assert.equal((await quiet(() => call(request('/', { headers: { cookie } })))).status, 403);
  });

  test('Escrituras: sin sesión 401, sin CSRF 403 (auditado), y cerrar sesión lleva a la salida de Access', async () => {
    const jwt = token(KEY);
    const form = (body, cookie) => ({ jwt, method: 'POST', headers: { origin: `https://${HOST}`, 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body });
    assert.equal((await call(request('/logout', form('csrf=x')))).status, 401);
    const cookie = cookieOf(await call(request('/', { jwt })));
    assert.equal((await call(request('/logout', form('csrf=incorrecto', cookie)))).status, 403);
    assert.equal(store.rows("SELECT count(*) AS n FROM admin_audit_log WHERE action = 'csrf_rechazado'")[0].n, 1);
    const csrf = store.rows('SELECT csrf_token FROM admin_sessions')[0].csrf_token;
    // Desde otro sitio, rechazado aunque el CSRF sea correcto
    assert.equal((await call(request('/logout', { ...form(`csrf=${csrf}`, cookie), headers: { ...form('', cookie).headers, origin: 'https://otro.example' } }))).status, 403);
    const logout = await call(request('/logout', form(`csrf=${csrf}`, cookie)));
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.get('location'), '/cdn-cgi/access/logout');
    assert.equal(store.rows('SELECT count(*) AS n FROM admin_sessions')[0].n, 0);
  });

  test('El modo local no cambia: sin sus condiciones responde 403 y no acepta un token de Access', async () => {
    env = { DB: store.d1, AUTH_MODE: 'local', SESSION_SECRET: 's', ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD_HASH: 'h', ADMIN_PASSWORD_SALT: '00' };
    assert.equal((await call(request('/', { jwt: token(KEY) }))).status, 403);
    const local = new Request('http://127.0.0.1:8787/login', { headers: { host: '127.0.0.1:8787' } });
    assert.equal((await call(local)).status, 403);
    env = { ...env, LOCAL_DEV_MARKER: 'jfitness-local-only' };
    const form = await call(local);
    assert.equal(form.status, 200);
    assert.match(await form.text(), /name="password"/);
  });
});
