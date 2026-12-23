// Operación local del panel (etapa G, momento 3), sin Worker: handleRequest con OPERACION_LOCAL sobre
// SQLite en memoria. Ninguna acción sobre pedidos, el Cron no corre y con un secreto de producción en el
// entorno el panel no responde. La sesión es la de Access de las pruebas del panel: la protección no
// depende del modo de autenticación.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { clearAccessKeys } from '../src/access.ts';
import worker, { handleRequest } from '../src/index.ts';
import { protectedRoutes } from '../src/routes.ts';
import { accessEnv, HOST, newKey, startAccess, token } from './access-mock.mjs';
import { memoryD1 } from './d1-memory.mjs';

const KEY = newKey('clave-operacion');
let access;
let store;
let env;

before(async () => { access = await startAccess([KEY]); });
after(() => access.close());
beforeEach(() => {
  clearAccessKeys();
  store = memoryD1();
  env = accessEnv(store.d1, access.certsUrl, { OPERACION_LOCAL: 'preparacion' });
});

const call = (req, currentEnv = env) => handleRequest(req, currentEnv, protectedRoutes, 'nonce');
async function panel() {
  const jwt = token(KEY);
  const first = await call(new Request(`https://${HOST}/`, { headers: { host: HOST, 'cf-access-jwt-assertion': jwt } }));
  const cookie = first.headers.getSetCookie().find((line) => line.startsWith('__Host-jf_admin=')).split(';')[0];
  const csrf = store.rows('SELECT csrf_token FROM admin_sessions ORDER BY created_at DESC LIMIT 1')[0].csrf_token;
  const headers = { host: HOST, 'cf-access-jwt-assertion': jwt, cookie };
  return {
    get: (path) => call(new Request(`https://${HOST}${path}`, { headers })),
    post: (path, fields = {}) => {
      const body = new URLSearchParams({ csrf, ...fields }).toString();
      return call(new Request(`https://${HOST}${path}`, {
        method: 'POST', body, headers: { ...headers, origin: `https://${HOST}`, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)) },
      }));
    },
  };
}

function paidOrder() {
  const id = 'b'.repeat(32);
  store.db.exec("INSERT OR IGNORE INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías'); INSERT OR IGNORE INTO products (id, slug, name, category_id) VALUES ('guia', 'guia', 'Guía', 'guias')");
  store.db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash, paid_at) VALUES (?, 'comprador@example.com', 'paid', 1000, ?, datetime('now'))").run(id, `h${id}`);
  store.db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES ('item-1', ?, 'guia', 'Guía', 1000)").run(id);
  return id;
}
const snapshot = (order) => JSON.stringify({
  order: store.rows('SELECT status, access_version FROM orders WHERE id = ?', order),
  items: store.rows('SELECT blocked FROM order_items'),
  emails: store.rows('SELECT COUNT(*) AS n FROM email_log'),
  events: store.rows('SELECT COUNT(*) AS n FROM payment_events'),
});

describe('Operación local', () => {
  test('Toda acción sobre pedidos responde 403, no cambia nada y queda en la auditoría', async () => {
    const order = paidOrder();
    const user = await panel();
    const before = snapshot(order);
    for (const [path, fields] of [
      [`/orders/${order}/resend`, {}],
      [`/orders/${order}/revoke`, { confirmar: 'si' }],
      [`/orders/${order}/items/item-1/block`, {}],
      [`/orders/${order}/items/item-1/unblock`, {}],
      [`/orders/${order}/payments/123/restitute`, { confirmar: 'si', motivo: 'Resuelto a favor de la tienda', evidencia: 'caso 1' }],
    ]) {
      const response = await user.post(path, fields);
      assert.equal(response.status, 403, path);
      assert.deepEqual(await response.json(), { error: 'Bloqueado en la operación local' }, path);
    }
    assert.equal(snapshot(order), before);
    assert.equal(store.rows("SELECT COUNT(*) AS n FROM admin_audit_log WHERE action = 'operacion_local_bloqueada'")[0].n, 5);
  });

  test('Ver pedidos y las demás páginas sigue permitido', async () => {
    const order = paidOrder();
    const user = await panel();
    for (const path of ['/', '/orders', `/orders/${order}`, '/review', '/notifications', '/emails', '/products']) {
      assert.equal((await user.get(path)).status, 200, path);
    }
  });

  test('Las acciones de productos no se bloquean (siguen sus propias reglas)', async () => {
    const user = await panel();
    const response = await user.post('/products/no-existe/publish');
    assert.equal(response.status, 404);
  });

  test('Sin OPERACION_LOCAL las acciones sobre pedidos no se bloquean (el panel desplegado no la tiene)', async () => {
    env = accessEnv(store.d1, access.certsUrl);
    const order = paidOrder();
    const user = await panel();
    const response = await user.post(`/orders/${order}/revoke`, { confirmar: 'si' });
    assert.notEqual(response.status, 403);
  });

  test('Con un secreto de producción en el entorno el panel no responde nada', async () => {
    for (const name of ['MP_ACCESS_TOKEN', 'RESEND_API_KEY', 'ACCESS_TOKEN_SECRET']) {
      const unsafe = { ...env, [name]: 'valor' };
      for (const req of [new Request(`https://${HOST}/login`, { headers: { host: HOST } }), new Request(`https://${HOST}/`, { headers: { host: HOST, 'cf-access-jwt-assertion': token(KEY) } })]) {
        const response = await call(req, unsafe);
        assert.equal(response.status, 500, name);
        assert.deepEqual(await response.json(), { error: 'Configuración insegura para la operación local' });
      }
    }
    assert.equal(store.rows('SELECT COUNT(*) AS n FROM admin_sessions')[0].n, 0, 'no se creó ninguna sesión');
  });

  test('El Cron no corre en la operación local, aunque haya credenciales', async (t) => {
    t.mock.method(console, 'log', () => {});
    let scheduled = 0;
    await worker.scheduled({}, { ...env, MP_ACCESS_TOKEN: 'TEST-x', MP_COLLECTOR_ID: '1' }, { waitUntil: () => { scheduled += 1; } });
    assert.equal(scheduled, 0);
  });
});

describe('Lista cerrada de escrituras del panel', () => {
  test('Toda ruta POST está clasificada: las de pedidos, accesos y pagos, marcadas; las demás, solo productos, códigos y sesión', () => {
    const post = protectedRoutes.filter((route) => route.method === 'POST');
    const blocked = post.filter((route) => route.orders).map((route) => route.path).sort();
    const allowed = post.filter((route) => !route.orders).map((route) => route.path).sort();
    assert.deepEqual(blocked, [
      '/orders/:id/items/:item/block', '/orders/:id/items/:item/unblock', '/orders/:id/payments/:payment/restitute', '/orders/:id/resend', '/orders/:id/revoke',
    ]);
    assert.deepEqual(allowed, [
      '/codes', '/codes/:code/deactivate', '/logout', '/products', '/products/:id', '/products/:id/archive', '/products/:id/cover', '/products/:id/cover/remove',
      '/products/:id/pdf', '/products/:id/publish', '/products/:id/restore', '/products/:id/unpublish',
    ]);
    assert.ok(protectedRoutes.filter((route) => route.method !== 'POST').every((route) => !route.orders), 'una lectura nunca se marca');
  });
});

describe('Perfil de operación local', () => {
  test('Activa OPERACION_LOCAL y el modo local, sin Cron ni direcciones públicas, con D1 y KV remotos', () => {
    const text = readFileSync(new URL('../wrangler.operacion.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    const config = JSON.parse(text);
    assert.equal(config.vars.OPERACION_LOCAL, 'preparacion');
    assert.equal(config.vars.AUTH_MODE, 'local');
    assert.equal(config.triggers, undefined);
    assert.equal(config.routes, undefined);
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.ok([...config.d1_databases, ...config.kv_namespaces].every((item) => item.remote === true));
    const script = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).scripts['admin:operacion'];
    assert.equal(script, 'node scripts/admin-operacion.mjs');
  });

  test('El lanzador usa la configuración de operación, 127.0.0.1 y el archivo de credenciales con ruta absoluta', async () => {
    const { operationArgs, OPERATION_CONFIG, OPERATION_ENV_FILE } = await import('../../scripts/admin-operacion.mjs');
    const args = operationArgs();
    const value = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(value('--config'), OPERATION_CONFIG);
    assert.ok(OPERATION_CONFIG.endsWith(path.join('admin', 'wrangler.operacion.jsonc')));
    assert.equal(value('--ip'), '127.0.0.1');
    // Wrangler resuelve una ruta relativa desde admin/: tiene que ser absoluta
    assert.ok(path.isAbsolute(value('--env-file')));
    assert.equal(value('--env-file'), OPERATION_ENV_FILE);
    assert.ok(OPERATION_ENV_FILE.endsWith(path.join('admin', '.dev.vars.operacion')));
    assert.ok(!args.some((arg) => ['--test-scheduled', '--remote', '--x-remote-bindings'].includes(arg)));
  });
});
