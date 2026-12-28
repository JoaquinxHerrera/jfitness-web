// Preparación compartida de las partes cart y checkout: compila la tienda en la carpeta de la
// corrida, la levanta con Wrangler sobre datos de prueba propios (no usa dist/ ni la base local de
// trabajo) y con Mercado Pago simulado en 127.0.0.1. El token es inventado en cada corrida.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHarness, root } from './harness.mjs';
import { COLLECTOR, startMercadoPago } from './mp-mock.mjs';
import { buildStore } from './store-build.mjs';

export const GUIDE = 'guia-de-definicion';
export const RECIPES = 'recetas-proteicas';
export const COVER = '123e4567-e89b-42d3-a456-426614174000.png';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
export const sellable = (price) => `status = 'published', description = 'Descripción', price_cents = ${price}, image = '/media/covers/${COVER}', archived_at = NULL`;
export const checkoutKey = (html) => html.match(/name="clave" value="([0-9a-f]{32})"/)?.[1];
export const cartCount = (html) => Number(html.match(/data-cart-count="(\d+)"/)?.[1]);

export function storeSetup({ suite, port, inspectorPort, mpPort }) {
  const BASE = `http://127.0.0.1:${port}`;
  const harness = createHarness({ suite, port, inspectorPort });
  const token = `TEST-${randomBytes(16).toString('hex')}`;
  // Secreto de acceso sintético de la corrida (etapa C): nunca el de .dev.vars
  const secret = randomBytes(32).toString('base64url');
  const store = { BASE, harness, token, secret, mp: null };
  let resetFile;

  store.sql = (command) => harness.wrangler('d1', 'execute', 'jfitness', '--command', command);
  store.rows = (query) => JSON.parse(harness.wrangler('d1', 'execute', 'jfitness', '--json', '--command', query))[0].results;
  store.set = (id, fields) => store.sql(`UPDATE products SET ${fields} WHERE id = '${id}'`);
  store.count = (table) => store.rows(`SELECT COUNT(*) AS total FROM ${table}`)[0].total;

  store.start = async (vars = {}) => {
    await harness.prepare();
    execFileSync(process.execPath, [path.join(root, 'scripts', 'seed.mjs')], { cwd: root, stdio: 'ignore' });
    resetFile = path.join(harness.stateDir, 'reset.sql');
    // payment_events solo admite agregar: entre pruebas se quita su disparador, se vacía y se vuelve a
    // crear con la definición que dejó la migración
    const [{ sql: keepEvents }] = store.rows("SELECT sql FROM sqlite_master WHERE name = 'payment_events_sin_delete'");
    // La bandeja de avisos (etapa B) tampoco admite borrar: igual que payment_events
    const [{ sql: keepInbox }] = store.rows("SELECT sql FROM sqlite_master WHERE name = 'payment_notifications_sin_delete'");
    writeFileSync(resetFile, `DROP TRIGGER IF EXISTS falla_item;\nDELETE FROM payments;\nDROP TRIGGER payment_events_sin_delete;\nDELETE FROM payment_events;\n${keepEvents};\nDROP TRIGGER payment_notifications_sin_delete;\nDELETE FROM payment_notifications;\n${keepInbox};\nDELETE FROM return_checks;\nDELETE FROM access_attempts;\nDELETE FROM funnel_counts;\nDELETE FROM order_items;\nDELETE FROM orders;\nDELETE FROM product_files;\nDELETE FROM products;\n${readFileSync(path.join(root, 'db', 'seed.sql'), 'utf8')}`);
    const outDir = path.join(harness.stateDir, 'dist');
    await harness.stage('compilar la tienda', async () => {
      buildStore(root, outDir, path.join(harness.stateDir, 'tmp'));
    });
    // La portada en KV (MEDIA), con su tamaño como metadato, como la sube el panel
    const cover = path.join(harness.stateDir, 'portada.png');
    writeFileSync(cover, PNG);
    harness.wrangler('kv', 'key', 'put', `covers/${COVER}`, '--binding', 'MEDIA', '--preview', '--path', cover, '--metadata', JSON.stringify({ size: PNG.length }));
    store.mp = await startMercadoPago(mpPort);
    await harness.startServer({ MP_ACCESS_TOKEN: token, MP_COLLECTOR_ID: COLLECTOR, MP_API_BASE: store.mp.base, ACCESS_TOKEN_SECRET: secret, ...vars }, { config: path.join(outDir, 'server', 'wrangler.json'), readyPath: '/' });
  };

  store.reset = () => {
    harness.wrangler('d1', 'execute', 'jfitness', '--file', resetFile);
    store.set(GUIDE, sellable(1250050));
    store.set(RECIPES, sellable(800000));
    store.mp.reset();
  };

  store.close = async () => {
    await store.mp?.close();
    await harness.close();
  };

  // Un navegador mínimo: guarda las cookies que recibe y manda Origin en los formularios, como Chrome
  store.browser = () => {
    const jar = new Map();
    const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const keep = (response) => {
      for (const line of response.headers.getSetCookie()) {
        const [pair, ...attributes] = line.split(';');
        const [name, value] = pair.split('=');
        const expired = attributes.some((item) => /max-age=0/i.test(item) || /expires=Thu, 01 Jan 1970/i.test(item));
        if (expired || value === '') jar.delete(name.trim()); else jar.set(name.trim(), value);
      }
      return response;
    };
    return {
      jar,
      get: async (url, headers = {}) => keep(await fetch(`${BASE}${url}`, { redirect: 'manual', headers: { cookie: cookie(), ...headers } })),
      post: async (fields, { origin = BASE } = {}) => keep(await fetch(`${BASE}/carrito`, {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie: cookie(), origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields),
      })),
      page: async (url) => (await keep(await fetch(`${BASE}${url}`, { redirect: 'manual', headers: { cookie: cookie() } }))).text(),
    };
  };

  return store;
}
