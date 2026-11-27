// Roturas intencionales: comprueba que las pruebas fallan cuando se quita una protección.
// Trabaja solo en una copia temporal fuera del proyecto. Nunca escribe en los archivos originales
// ni copia admin/.dev.vars. Sin reintentos: una corrida inválida se informa como inválida.
// Una rotura cuenta como detectada solo si la corrida terminó sola, ejecutó todas las pruebas y
// fallaron exactamente las esperadas (scripts/mutations-expected.json).
// Uso: npm run test:mutations [-- --suite=browser|security|products|payments|reconcile|access|downloads|email|recovery|email-queue|admin-access|orders] [--only=nombre,nombre]
//      [--parts=parte,parte] [--dir=carpeta-base-fuera-del-proyecto] [--record]
// --parts (solo con --suite=products) corre cada rotura contra las partes indicadas. La comparación
// usa solo las pruebas esperadas de esas partes, y --record reemplaza solo esas: las esperadas de las
// demás partes se conservan tal cual en esperados.json.
// Sin --suite corre Chrome y seguridad. Productos tarda horas: solo con --suite=products.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCESS_MUTATIONS, ADMIN_ACCESS_MUTATIONS, DOWNLOAD_MUTATIONS, EMAIL_MUTATIONS, EMAIL_QUEUE_MUTATIONS, ORDERS_MUTATIONS, PAYMENT_MUTATIONS, PRODUCT_MUTATIONS,
  RECONCILE_MUTATIONS, RECOVERY_MUTATIONS,
} from './product-mutations.mjs';
import { findSecrets, isSecretFile } from '../admin/test/store-build.mjs';
import { COMPLETED, SUITES, describeNetwork, describeStartup, durationWarning, judge, mergeRuns, runDirectory, runSuite, stopActive } from './run-tests.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
// Las partes store, cart y checkout compilan la tienda en la copia: necesita su configuración y public/
const COPIED = ['admin/src', 'admin/test', 'admin/wrangler.jsonc', 'migrations', 'src', 'public', 'dist', 'scripts', 'db', 'package.json', 'astro.config.mjs', 'tsconfig.json', 'wrangler.jsonc', '.gitignore'];
const SELECTABLE = ['browser', 'security', 'products', 'payments', 'reconcile', 'access', 'downloads', 'email', 'recovery', 'email-queue', 'admin-access', 'orders'];
const DEFAULT_SUITES = ['browser', 'security'];
const PRODUCT_PARTS = ['products', 'product-forms', 'product-status', 'product-rules', 'product-covers', 'product-media', 'product-files', 'product-files-unit', 'store', 'cart', 'checkout', 'checkout-return'];

const SAFE = "if (!SAFE_METHODS.has(request.method) && !sameOrigin(request, url)) return json(403, 'Origen no permitido');";
const SESSION = 'if (!session) return unauthenticated(url, method);';
const COMMON = [
  ['Cookie sin HttpOnly', 'admin/src/auth.ts', 'Path=/; HttpOnly; Secure;', 'Path=/; Secure;'],
  ['Logout no invalida', 'admin/src/routes.ts', '      await destroySession(request, env);\n', ''],
  ['Sin sesión obligatoria', 'admin/src/index.ts', SESSION, "if (!session) return json(200, 'abierto');"],
  ['Sin bloqueo', 'admin/src/index.ts', 'if (await lockedUntil(env)) {', 'if (false) {'],
  ['Sin validar origen', 'admin/src/index.ts', SAFE, ''],
];
const MUTATIONS = {
  browser: [
    ['Fallo original: Origin null', 'admin/src/index.ts', "headers.set('referrer-policy', 'same-origin');", "headers.set('referrer-policy', 'no-referrer');"],
    ...COMMON,
    ['Sin bloqueo de iframe', 'admin/src/index.ts', "frame-ancestors 'none'", 'frame-ancestors *'],
    ['Sin recarga al restaurar', 'admin/src/views.ts', 'if(event.persisted)location.reload()', 'if(false)location.reload()', 'restaura'],
    ['Scripts sin nonce permitidos', 'admin/src/index.ts', "script-src 'nonce-${nonce}';", "script-src 'unsafe-inline';"],
    // Sin el ícono vacío Chrome pide /favicon.ico al abrir una página: un pedido extra que puede reemplazar el token del formulario
    ['Favicon quitado', 'admin/src/views.ts', '<link rel="icon" href="data:,">\n', ''],
  ],
  security: [
    ...COMMON,
    ['Sin validar CSRF', 'admin/src/index.ts', 'if (!(await safeEqual(token, session.csrfToken))) {', 'if (false) {'],
    ['Sin restricción de host', 'admin/src/auth.ts', "    hostname === LOCAL_HOST &&\n    host.split(':')[0] === LOCAL_HOST &&\n", ''],
    ['Sin marcador local', 'admin/src/auth.ts', '    env.LOCAL_DEV_MARKER === LOCAL_MARKER &&\n', ''],
    ['Cookie sin SameSite', 'admin/src/auth.ts', 'Secure; SameSite=Strict;', 'Secure;'],
    ['Sin firma de cookie', 'admin/src/auth.ts', 'if (!token || !signature || !(await verifySignature(env.SESSION_SECRET!, token, signature))) return null;', 'if (!token) return null;'],
    ['Sin vencimiento', 'admin/src/auth.ts', 'if (!row || row.expires_at <= Date.now()) return null;', 'if (!row) return null;'],
    // Etapa E1: la sesión vale solo para el email esperado (ADMIN_EMAIL en local, el de Access en producción)
    ['Sin chequeo de usuario', 'admin/src/auth.ts', '  if (!expected || row.email.toLowerCase() !== expected.toLowerCase()) return null;\n', ''],
    ['Scripts sin nonce permitidos', 'admin/src/index.ts', "script-src 'nonce-${nonce}';", "script-src 'unsafe-inline';"],
    ['Nonce fijo', 'admin/src/index.ts', 'const nonce = randomHex(16);', "const nonce = '0123456789abcdef0123456789abcdef';"],
    ['Sin recarga al restaurar', 'admin/src/views.ts', 'if(event.persisted)location.reload()', 'if(false)location.reload()'],
    ['Ruta pública agregada', 'admin/src/routes.ts', "export const PUBLIC_ROUTES = ['GET /login', 'POST /login'];", "export const PUBLIC_ROUTES = ['GET /login', 'POST /login', 'GET /api/session'];"],
  ],
  products: PRODUCT_MUTATIONS,
  // Confirmación de pagos (MVP, etapa A): solo la parte payments, sin Worker
  payments: PAYMENT_MUTATIONS,
  // Reconciliación (MVP, etapa B): solo la parte reconcile, sin Worker
  reconcile: RECONCILE_MUTATIONS,
  // Acceso y descargas (MVP, etapa C): la lógica contra la parte access y las rutas contra downloads
  access: ACCESS_MUTATIONS,
  downloads: DOWNLOAD_MUTATIONS,
  // Email y /mis-compras (MVP, etapa D), sin Worker: cada lista contra su parte (email, recovery y email-queue)
  email: EMAIL_MUTATIONS,
  recovery: RECOVERY_MUTATIONS,
  'email-queue': EMAIL_QUEUE_MUTATIONS,
  // Panel mínimo (MVP, etapa E), sin Worker: Access contra admin-access y lo demás contra orders
  'admin-access': ADMIN_ACCESS_MUTATIONS,
  orders: ORDERS_MUTATIONS,
};

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? walk(full) : [full];
});
const fingerprint = () => {
  const hash = createHash('sha256');
  for (const file of ['admin/src', 'admin/test', 'src', 'scripts'].flatMap((dir) => walk(path.join(project, dir))).sort()) hash.update(file).update(readFileSync(file));
  return hash.digest('hex');
};

const option = (name) => process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const selected = option('suite') ? [option('suite')] : DEFAULT_SUITES;
if (!selected.every((name) => SELECTABLE.includes(name))) throw new Error('Suite desconocida');
const only = option('only')?.split(',').map((name) => name.trim()).filter(Boolean);
const unknown = only?.filter((name) => !selected.some((suite) => MUTATIONS[suite].some(([mutation]) => mutation === name)));
if (unknown?.length) throw new Error(`Rotura desconocida en ${selected.join(', ')}: ${unknown.join(', ')}`);
if (!existsSync(path.join(project, 'dist'))) throw new Error('Falta compilar la tienda: npm run build');
const parts = option('parts')?.split(',').map((name) => name.trim()).filter(Boolean);
if (parts && (selected.join() !== 'products' || !parts.length || parts.some((name) => !PRODUCT_PARTS.includes(name)))) throw new Error('--parts solo con --suite=products y partes de productos');
const runParts = parts ?? PRODUCT_PARTS;
// Nombres de las pruebas de las partes que corren: solo esas cuentan al comparar y al registrar
const testNames = (files) => new Set(files.flatMap((file) => [...readFileSync(path.join(project, file), 'utf8').matchAll(/^\s*test\((['"])(.*?)\1/gm)].map((match) => match[2])));
const inParts = parts ? testNames(parts.flatMap((name) => SUITES[name].files)) : null;
const ownExpected = (list) => (list && inParts ? list.filter((name) => inParts.has(name)) : list);
const keepOthers = (list) => (inParts ? (list ?? []).filter((name) => !inParts.has(name)) : []);

const recording = process.argv.includes('--record');
const expectedFile = path.join(project, 'scripts', 'mutations-expected.json');
const expected = existsSync(expectedFile) ? JSON.parse(readFileSync(expectedFile, 'utf8')) : {};

const before = fingerprint();
const customDir = option('dir');
const baseDir = customDir ?? os.tmpdir();
const copy = mkdtempSync(path.join(baseDir, 'jfitness-roturas-'));
const relative = path.relative(project, copy); // en otro disco devuelve una ruta absoluta
if (!relative.startsWith('..') && !path.isAbsolute(relative)) throw new Error('La copia temporal quedó dentro del proyecto');
const link = path.join(copy, 'node_modules');

// El enlace se quita primero y por separado: borrarlo nunca debe tocar el node_modules real
function removeCopy() {
  if (!existsSync(copy)) return;
  try { unlinkSync(link); } catch { try { rmdirSync(link); } catch { /* ya no existe */ } }
  if (existsSync(link)) throw new Error(`No se pudo quitar el enlace ${link}; no se borra la copia`);
  rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { stopActive(); removeCopy(); process.exit(130); });

// Los registros de cada corrida se escriben en el proyecto: sobreviven al borrado de la copia
const runsDir = runDirectory(`roturas-${path.parse(copy).root[0].toUpperCase()}`);
mkdirSync(runsDir, { recursive: true });
const summary = path.join(runsDir, 'resumen.txt');
let runNumber = 0;
const run = (suite, name) => {
  runNumber += 1;
  const slug = name.normalize('NFD').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
  return runSuite({ ...SUITES[suite], cwd: copy, runDir: path.join(runsDir, `${String(runNumber).padStart(3, '0')}-${suite}-${slug}`) });
};

// Productos: cada rotura corre contra todas las partes, cada una con su límite y, salvo las de
// fallas simuladas, con su propio Worker
async function runTarget(suite, name) {
  if (suite !== 'products') return run(suite, name);
  const parts = [];
  const results = [];
  for (const part of runParts) results.push({ ...(await run(part, `${name} ${part}`)), name: part });
  return { ...mergeRuns(results), parts: results };
}
const describeRun = (result) => `${result.state}, fallan ${result.fail}, pasan ${result.pass}, cortadas ${result.cancelled}, salida ${result.exit}, ${result.seconds} s`;

const recorded = {};
let problems = 0;
let detected = 0;
let unreproducible = 0;
let skipped = 0;
const say = (line) => { console.log(line); appendFileSync(summary, `${line}\n`); };
const details = (result) => {
  describeStartup(result).forEach((line) => say(`  ${line}`));
  if (result.network.node.length || result.network.chrome?.violations.length) describeNetwork(result.network).forEach((line) => say(`  ${line}`));
};

try {
  mkdirSync(path.join(copy, 'admin'));
  // dist/server puede tener la copia de .dev.vars que hace la compilación: las credenciales no se copian
  for (const item of COPIED) cpSync(path.join(project, item), path.join(copy, item), { recursive: true, filter: (source) => !isSecretFile(source) });
  const secrets = findSecrets(copy);
  if (secrets.length) throw new Error(`La copia contiene credenciales: ${secrets.map((file) => path.relative(copy, file)).join(', ')}`);
  symlinkSync(path.join(project, 'node_modules'), link, 'junction');
  execFileSync('git', ['init', '-q'], { cwd: copy, stdio: 'ignore' });

  for (const suite of selected) {
    const base = await runTarget(suite, 'copia sin cambios');
    say(`[${suite}] Copia sin cambios: ${base.state === COMPLETED ? 'OK' : 'INVÁLIDA'} (${describeRun(base)})`);
    // El aviso de duración va por parte, como en test:all; solo informativo
    for (const part of base.parts ?? [base]) {
      const warning = durationWarning(part);
      if (warning) say(`  ${part.name ?? suite}: ${warning}`);
    }
    if (base.state !== COMPLETED) {
      problems += 1;
      details(base);
      say(`  Registro: ${base.outputFile}`);
      continue;
    }

    for (const [name, file, target, replacement, needsRestore] of MUTATIONS[suite]) {
      if (only && !only.includes(name)) continue;
      const full = path.join(copy, file);
      const original = readFileSync(full, 'utf8');
      const normalized = original.replaceAll('\r\n', '\n');
      if (normalized.split(target).length !== 2) { problems += 1; say(`[${suite}] ${name}: NO APLICA (el texto no aparece exactamente una vez)`); continue; }
      writeFileSync(full, normalized.replace(target, () => replacement));
      const result = await runTarget(suite, name);
      writeFileSync(full, original);
      const key = `${suite}|${name}`;
      const own = ownExpected(expected[key]);
      let state = judge(result, recording ? result.failed : own);
      // Con --parts se registran las de estas partes y se conservan las esperadas de las demás
      if (recording && state === 'DETECTADA') { state = 'REGISTRADA'; recorded[key] = [...keepOthers(expected[key]), ...result.failed].sort(); }
      // Con --parts, una rotura que no afecta a estas partes no es un problema solo si no se esperaba que
      // las afectara. Con esperadas propias es NO DETECTADA también al registrar, y no se escribe: el
      // registro nunca descarta esperadas existentes en silencio
      const untouched = inParts && state === 'NO DETECTADA' && !own?.length;
      if (untouched) {
        state = 'SIN EFECTO EN ESTAS PARTES';
        if (recording) recorded[key] = keepOthers(expected[key]);
        skipped += 1;
      }
      // Chrome solo restaura de memoria en algunas ubicaciones: acá la ausencia de fallo no prueba nada
      else if (state === 'NO DETECTADA' && needsRestore && customDir) { state = 'NO REPRODUCIBLE EN ESTA UBICACIÓN (Chrome no restauró)'; unreproducible += 1; }
      else if (state === 'DETECTADA' || state === 'REGISTRADA') detected += 1;
      else problems += 1;
      say(`[${suite}] ${name}: ${state} (${describeRun(result)})`);
      if (!result.closed) say('  No se pudo confirmar el cierre de los procesos');
      // Al registrar, las esperadas anteriores que ya no fallan quedan a la vista antes de copiar la lista
      const dropped = (own ?? []).filter((item) => !result.failed.includes(item));
      if (state === 'REGISTRADA' && dropped.length) say(`  Esperadas anteriores que ya no fallan (revisar antes de copiar): ${dropped.join(' | ')}`);
      if (state !== 'DETECTADA' && state !== 'REGISTRADA') {
        if (state === 'FALLOS DISTINTOS A LOS ESPERADOS') {
          const wanted = ownExpected(expected[key]) ?? [];
          say(`  Esperadas que no fallaron: ${wanted.filter((item) => !result.failed.includes(item)).join(' | ') || 'ninguna'}`);
          say(`  Fallaron sin estar esperadas: ${result.failed.filter((item) => !wanted.includes(item)).join(' | ') || 'ninguna'}`);
        } else {
          if (state === 'NO DETECTADA' && own?.length) say(`  Esperadas que no fallaron: ${own.join(' | ')}`);
          result.failed.forEach((item) => say(`  ✖ ${item}`));
        }
        details(result);
        say(`  Registro: ${result.outputFile}`);
      }
    }
  }
} finally {
  try {
    removeCopy();
  } catch (error) {
    problems += 1;
    say(`No se pudo borrar la copia temporal ${copy}: ${error.message}`);
  }
}

const after = fingerprint();
say(`Archivos originales sin cambios: ${after === before ? 'sí' : 'NO'}`);
say(`node_modules intacto: ${existsSync(path.join(project, 'node_modules', 'astro', 'package.json')) ? 'sí' : 'NO'}`);
if (after !== before) problems += 1;
// "Todas detectadas" solo sin problemas, sin roturas no reproducibles y sin roturas sin efecto
const verdict = problems || unreproducible ? '' : skipped ? `: sin problemas; ${skipped} sin efecto en estas partes (se detectan en otras)` : ': todas detectadas';
say(`Resultado: ${detected} detectada(s), ${unreproducible} no reproducible(s) en esta ubicación, ${problems} problema(s)${inParts ? `, ${skipped} sin efecto en ${parts.join(', ')}` : ''}${verdict}`);
say(`Registros: ${runsDir}`);
if (recording) writeFileSync(path.join(runsDir, 'esperados.json'), `${JSON.stringify(recorded, null, 2)}\n`);
copyFileSync(summary, path.join(project, '.test-logs', 'roturas-ultima-corrida.txt'));
process.exit(problems === 0 ? 0 : 1);
