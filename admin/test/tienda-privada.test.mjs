// Cierre privado de la tienda (etapa G, momento 3), sin Worker: la función que llama el middleware antes
// de leer D1, con pedidos armados a mano, y el aviso de Mercado Pago sin firma detrás del cierre.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { handleNotification } from '../../src/lib/notifications.ts';
import { PRIVATE_COOKIE, privateStoreResponse } from '../../src/lib/private-store.ts';
import { memoryD1 } from './d1-memory.mjs';
import { COLLECTOR } from './mp-mock.mjs';

const KEY = randomBytes(32).toString('base64url');
const SITE = 'https://jotafitness.com.ar';
const ENV = { TIENDA_PRIVADA_CLAVE: KEY };
const request = (path, { method = 'GET', cookie, host = SITE } = {}) =>
  new Request(`${host}${path}`, { method, headers: cookie === undefined ? {} : { cookie } });
const passes = async (req, env = ENV) => (await privateStoreResponse(req, env)) === null;

describe('Tienda cerrada fuera de local', () => {
  test('Sin la cookie, ninguna página ni ruta de la API responde: 404 sin datos y sin indexar', async () => {
    for (const path of ['/', '/productos', '/productos/guia', '/carrito', '/descargas', '/mis-compras', '/api/acceso', '/media/covers/x.png', '/no-existe']) {
      for (const method of ['GET', 'POST']) {
        const response = await privateStoreResponse(request(path, { method }), ENV);
        assert.ok(response, `${method} ${path}`);
        assert.equal(response.status, 404);
        assert.equal(await response.text(), 'No encontrado');
        assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
        assert.equal(response.headers.get('cache-control'), 'no-store');
      }
    }
  });

  test('Con la cookie correcta entra, también junto a otras cookies', async () => {
    assert.ok(await passes(request('/', { cookie: `${PRIVATE_COOKIE}=${KEY}` })));
    assert.ok(await passes(request('/carrito', { method: 'POST', cookie: `jf_cart=abc; ${PRIVATE_COOKIE}=${KEY}; otra=1` })));
  });

  test('Una cookie incorrecta, parcial, con más texto o con otro nombre no entra', async () => {
    for (const cookie of [`${PRIVATE_COOKIE}=`, `${PRIVATE_COOKIE}=x`, `${PRIVATE_COOKIE}=${KEY.slice(0, -1)}`, `${PRIVATE_COOKIE}=${KEY}x`,
      `${PRIVATE_COOKIE}=${KEY.toUpperCase()}`, `x${PRIVATE_COOKIE}=${KEY}`, `${PRIVATE_COOKIE}x=${KEY}`, KEY]) {
      assert.equal(await passes(request('/', { cookie })), false, cookie);
    }
  });

  test('Sin el secreto, o con uno de menos de 32 caracteres, no entra nadie', async () => {
    for (const env of [{}, { TIENDA_PRIVADA_CLAVE: '' }, { TIENDA_PRIVADA_CLAVE: 'corta' }, { TIENDA_PRIVADA_CLAVE: 'x'.repeat(31) }]) {
      for (const cookie of [undefined, `${PRIVATE_COOKIE}=`, `${PRIVATE_COOKIE}=${env.TIENDA_PRIVADA_CLAVE ?? ''}`, `${PRIVATE_COOKIE}=undefined`]) {
        assert.equal(await passes(request('/', { cookie }), env), false, JSON.stringify({ env, cookie }));
      }
    }
  });

  test('Solo TIENDA_PUBLICA = "si" la abre; cualquier otro valor la deja cerrada', async () => {
    assert.ok(await passes(request('/'), { TIENDA_PUBLICA: 'si' }));
    for (const value of ['1', 'true', 'SI', 'sí', ' si', '']) {
      assert.equal(await passes(request('/'), { ...ENV, TIENDA_PUBLICA: value }), false, value);
    }
  });

  test('Las direcciones de workers.dev y de versión también quedan cerradas', async () => {
    for (const host of ['https://jfitness-store.cuenta.workers.dev', 'https://abc123-jfitness-store.cuenta.workers.dev', 'https://www.jotafitness.com.ar']) {
      assert.equal(await passes(request('/', { host })), false, host);
    }
  });

  test('En local (wrangler dev, astro dev y las pruebas) no aplica', async () => {
    for (const host of ['http://127.0.0.1:4321', 'http://localhost:4321', 'http://[::1]:4321']) {
      assert.ok(await passes(request('/', { host }), {}), host);
    }
  });
});

describe('Aviso de Mercado Pago', () => {
  test('Solo POST exacto a /api/mp/aviso pasa el cierre sin cookie', async () => {
    assert.ok(await passes(request('/api/mp/aviso?data.id=1&type=payment', { method: 'POST' }), {}), 'sin secreto también');
    for (const [method, path] of [['GET', '/api/mp/aviso'], ['POST', '/api/mp/aviso/'], ['POST', '/API/mp/aviso'], ['POST', '/api/mp/aviso2'], ['POST', '/api/mp'], ['PUT', '/api/mp/aviso']]) {
      assert.equal(await passes(request(path, { method })), false, `${method} ${path}`);
    }
  });

  test('Un aviso sin firma pasa el cierre y la ruta lo rechaza con 401, sin guardar nada', async () => {
    const store = memoryD1();
    const config = { token: 'TEST-cierre', api: 'http://127.0.0.1:1', siteUrl: SITE, collectorId: COLLECTOR };
    for (const headers of [{}, { 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'r1' }]) {
      const req = new Request(`${SITE}/api/mp/aviso?data.id=123&type=payment`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
      // Como el middleware: primero el cierre, después la ruta
      const status = (await privateStoreResponse(req, ENV))?.status ?? (await handleNotification(store.d1, config, 'clave-de-avisos', req, Date.now(), () => {}));
      assert.equal(status, 401, JSON.stringify(headers));
    }
    assert.equal(store.rows('SELECT COUNT(*) AS n FROM payment_notifications')[0].n, 0);
  });
});

describe('Desarrollo local', () => {
  const read = (file) => JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  test('wrangler dev, astro dev y d1 --local usan la base y los KV de trabajo, nunca los de producción', () => {
    // En local, Wrangler usa preview_database_id y preview_id si existen: con los ID reales, el simulador
    // abriría una base vacía y astro dev respondería 500 ("no such table: content")
    for (const file of ['wrangler.jsonc', 'admin/wrangler.jsonc']) {
      const config = read(file);
      const [db] = config.d1_databases;
      assert.equal(db.preview_database_id, '00000000-0000-0000-0000-000000000000', file);
      assert.notEqual(db.database_id, db.preview_database_id, file);
      assert.deepEqual(config.kv_namespaces.map((item) => [item.binding, item.preview_id]),
        [['FILES', '00000000000000000000000000000001'], ['MEDIA', '00000000000000000000000000000002']], file);
      assert.ok(config.kv_namespaces.every((item) => item.preview_id !== item.id && item.remote !== true), file);
      assert.ok(db.remote !== true, file);
    }
  });
  test('La tienda no guarda registros de invocación ni trazas (tendrían la cookie del cierre)', () => {
    const { observability } = read('wrangler.jsonc');
    assert.equal(observability.logs.invocation_logs, false);
    assert.equal(observability.traces.enabled, false);
  });
  test('El perfil de operación no tiene ID locales: sus bindings remotos usan los reales', () => {
    const config = read('admin/wrangler.operacion.jsonc');
    assert.ok(config.d1_databases.every((item) => item.preview_database_id === undefined));
    assert.ok(config.kv_namespaces.every((item) => item.preview_id === undefined));
  });
});

describe('Middleware', () => {
  test('El cierre corre antes de cualquier lectura de D1', () => {
    const source = readFileSync(new URL('../../src/middleware.ts', import.meta.url), 'utf8');
    const gate = source.indexOf('await privateStoreResponse(context.request, env)');
    const read = source.indexOf('loadSiteData(env.DB)');
    assert.ok(gate > 0 && read > 0 && gate < read);
    assert.match(source.slice(gate, read), /if \(closed\) return closed;/);
  });
});
