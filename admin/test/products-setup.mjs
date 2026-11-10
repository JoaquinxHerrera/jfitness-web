// Preparación común de las pruebas de productos: cada parte levanta su propio Worker real, con datos
// y secretos de prueba aislados. No lee admin/.dev.vars ni toca la base local de trabajo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach } from 'node:test';
import { createHarness, root } from './harness.mjs';
import { hashPassword, randomHex } from '../src/crypto.ts';

const EMAIL = 'prueba@example.com';
const PASSWORD = randomHex(16);
const SALT = randomHex(16);
const SESSION = '__Host-jf_admin';
const LOGIN = '__Host-jf_login';

export const VALID = { name: 'Guía de fuerza', slug: '', description: 'Rutina completa', price: '12.500,50', category_id: 'guias' };
export const SEEDED = 'guia-de-definicion';
export const seededForm = { ...VALID, name: 'Guía editada', slug: SEEDED };

let harness;
let resetFile;
export let BASE, cookie, csrf;

export const sql = (command) => harness.wrangler('d1', 'execute', 'jfitness', '--command', command);
// Para lo que no entra en un solo comando, como un trigger
export const sqlScript = (text) => {
  const file = path.join(harness.stateDir, 'script.sql');
  writeFileSync(file, text);
  return harness.wrangler('d1', 'execute', 'jfitness', '--file', file);
};
// Cualquier otro comando de Wrangler, siempre contra la carpeta de esta corrida
export const wranglerCommand = (...args) => harness.wrangler(...args);
export const seed = () => harness.wrangler('d1', 'execute', 'jfitness', '--file', 'db/seed.sql');
export const req = (url, options = {}) => fetch(`${BASE}${url}`, { redirect: 'manual', ...options });
const cookieValue = (response, name) => response.headers.getSetCookie().find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1).split(';')[0];
const csrfIn = (html) => html.match(/name="csrf" value="([0-9a-f]+)"/)[1];

async function login() {
  const form = await req('/login');
  const response = await req('/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `${LOGIN}=${cookieValue(form, LOGIN)}` },
    body: new URLSearchParams({ csrf: csrfIn(await form.text()), email: EMAIL, password: PASSWORD }),
  });
  assert.equal(response.status, 303);
  cookie = `${SESSION}=${cookieValue(response, SESSION)}`;
  csrf = csrfIn(await (await req('/', { headers: { cookie } })).text());
}

export const page = (url) => req(url, { headers: { cookie } });
export const text = async (url) => (await page(url)).text();
export const post = (url, fields, headers = {}) =>
  req(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie, ...headers }, body: new URLSearchParams({ csrf, ...fields }) });
export const rows = (query) => JSON.parse(harness.wrangler('d1', 'execute', 'jfitness', '--json', '--command', query))[0].results;
export const product = (id) => rows(`SELECT * FROM products WHERE id = '${id}'`)[0];

// Cada parte usa sus propios puertos y su propia carpeta temporal
export function setupProducts({ suite, port, inspectorPort }) {
  BASE = `http://127.0.0.1:${port}`;
  harness = createHarness({ suite, port, inspectorPort });

  before(async () => {
    await harness.prepare();
    execFileSync(process.execPath, [path.join(root, 'scripts', 'seed.mjs')], { cwd: root, stdio: 'ignore' });
    // Vaciar y volver a cargar en una sola llamada: cada llamada a Wrangler cuesta más de un segundo.
    // Los PDFs primero, porque apuntan a sus productos; la auditoría, para contar solo lo de cada prueba
    resetFile = path.join(harness.stateDir, 'reset.sql');
    writeFileSync(resetFile, `DELETE FROM product_files;\nDELETE FROM products;\nDELETE FROM admin_audit_log;\n${readFileSync(path.join(root, 'db', 'seed.sql'), 'utf8')}`);
    await harness.startServer({
      AUTH_MODE: 'local',
      LOCAL_DEV_MARKER: 'jfitness-local-only',
      ADMIN_EMAIL: EMAIL,
      ADMIN_PASSWORD_SALT: SALT,
      ADMIN_PASSWORD_HASH: await hashPassword(PASSWORD, SALT),
      SESSION_SECRET: randomHex(),
    });
  }, { timeout: 120000 });

  after(() => harness.close());

  // Cada prueba arranca con los productos iniciales y una sesión nueva
  beforeEach(async () => {
    harness.wrangler('d1', 'execute', 'jfitness', '--file', resetFile);
    await login();
  }, { timeout: 60000 });
}
