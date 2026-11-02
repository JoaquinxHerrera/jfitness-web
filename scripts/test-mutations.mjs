// Roturas intencionales: comprueba que las pruebas fallan cuando se quita una protección.
// Trabaja solo en una copia temporal fuera del proyecto. Nunca escribe en los archivos originales
// ni copia admin/.dev.vars. Sin reintentos: una corrida inválida se informa como inválida.
// Una rotura cuenta como detectada solo si la corrida terminó sola, ejecutó todas las pruebas y
// fallaron exactamente las esperadas (scripts/mutations-expected.json).
// Uso: npm run test:mutations [-- --suite=browser|security] [--dir=carpeta-base-fuera-del-proyecto] [--record]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPLETED, SUITES, judge, runDirectory, runSuite, stopActive } from './run-tests.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const COPIED = ['admin/src', 'admin/test', 'admin/wrangler.jsonc', 'migrations', 'src', 'dist', 'package.json', '.gitignore'];
const SELECTABLE = ['browser', 'security'];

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
  ],
  security: [
    ...COMMON,
    ['Sin validar CSRF', 'admin/src/index.ts', 'if (!(await safeEqual(token, session.csrfToken))) {', 'if (false) {'],
    ['Sin restricción de host', 'admin/src/auth.ts', "    hostname === LOCAL_HOST &&\n    host.split(':')[0] === LOCAL_HOST &&\n", ''],
    ['Sin marcador local', 'admin/src/auth.ts', '    env.LOCAL_DEV_MARKER === LOCAL_MARKER &&\n', ''],
    ['Cookie sin SameSite', 'admin/src/auth.ts', 'Secure; SameSite=Strict;', 'Secure;'],
    ['Sin firma de cookie', 'admin/src/auth.ts', 'if (!token || !signature || !(await verifySignature(env.SESSION_SECRET!, token, signature))) return null;', 'if (!token) return null;'],
    ['Sin vencimiento', 'admin/src/auth.ts', 'if (!row || row.expires_at <= Date.now()) return null;', 'if (!row) return null;'],
    ['Sin chequeo de usuario', 'admin/src/auth.ts', '  if (row.email.toLowerCase() !== env.ADMIN_EMAIL!.toLowerCase()) return null;\n', ''],
    ['Scripts sin nonce permitidos', 'admin/src/index.ts', "script-src 'nonce-${nonce}';", "script-src 'unsafe-inline';"],
    ['Nonce fijo', 'admin/src/index.ts', 'const nonce = randomHex(16);', "const nonce = '0123456789abcdef0123456789abcdef';"],
    ['Sin recarga al restaurar', 'admin/src/views.ts', 'if(event.persisted)location.reload()', 'if(false)location.reload()'],
    ['Ruta pública agregada', 'admin/src/routes.ts', "export const PUBLIC_ROUTES = ['GET /login', 'POST /login'];", "export const PUBLIC_ROUTES = ['GET /login', 'POST /login', 'GET /api/session'];"],
  ],
};

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? walk(full) : [full];
});
const fingerprint = () => {
  const hash = createHash('sha256');
  for (const file of [...walk(path.join(project, 'admin', 'src')), ...walk(path.join(project, 'admin', 'test'))].sort()) hash.update(file).update(readFileSync(file));
  return hash.digest('hex');
};

const argument = process.argv.find((item) => item.startsWith('--suite='))?.split('=')[1];
const selected = argument ? [argument] : SELECTABLE;
if (!selected.every((name) => SELECTABLE.includes(name))) throw new Error('Suite desconocida');
if (!existsSync(path.join(project, 'dist'))) throw new Error('Falta compilar la tienda: npm run build');

const recording = process.argv.includes('--record');
const expectedFile = path.join(project, 'scripts', 'mutations-expected.json');
const expected = existsSync(expectedFile) ? JSON.parse(readFileSync(expectedFile, 'utf8')) : {};

const before = fingerprint();
const customDir = process.argv.find((item) => item.startsWith('--dir='))?.split('=')[1];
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
  return runSuite({ ...SUITES[suite], cwd: copy, runDir: path.join(runsDir, `${String(runNumber).padStart(2, '0')}-${suite}-${slug}`) });
};
const describeRun = (result) => `${result.state}, fallan ${result.fail}, pasan ${result.pass}, cortadas ${result.cancelled}, salida ${result.exit}, ${result.seconds} s`;

const recorded = {};
let problems = 0;
const say = (line) => { console.log(line); appendFileSync(summary, `${line}\n`); };

try {
  mkdirSync(path.join(copy, 'admin'));
  for (const item of COPIED) cpSync(path.join(project, item), path.join(copy, item), { recursive: true });
  if (existsSync(path.join(copy, 'admin', '.dev.vars'))) throw new Error('La copia contiene .dev.vars');
  symlinkSync(path.join(project, 'node_modules'), link, 'junction');
  execFileSync('git', ['init', '-q'], { cwd: copy, stdio: 'ignore' });

  for (const suite of selected) {
    const base = await run(suite, 'copia sin cambios');
    say(`[${suite}] Copia sin cambios: ${base.state === COMPLETED ? 'OK' : 'INVÁLIDA'} (${describeRun(base)})`);
    if (base.state !== COMPLETED) {
      problems += 1;
      say(`  Registro: ${base.outputFile}`);
      continue;
    }

    for (const [name, file, target, replacement, needsRestore] of MUTATIONS[suite]) {
      const full = path.join(copy, file);
      const original = readFileSync(full, 'utf8');
      const normalized = original.replaceAll('\r\n', '\n');
      if (!normalized.includes(target)) { problems += 1; say(`[${suite}] ${name}: NO APLICA`); continue; }
      writeFileSync(full, normalized.replace(target, replacement));
      const result = await run(suite, name);
      writeFileSync(full, original);
      const key = `${suite}|${name}`;
      let state = judge(result, recording ? result.failed : expected[key]);
      if (recording && state === 'DETECTADA') { state = 'REGISTRADA'; recorded[key] = result.failed; }
      // Chrome solo restaura de memoria en algunas ubicaciones: acá la ausencia de fallo no prueba nada
      if (state === 'NO DETECTADA' && needsRestore && customDir) state = 'NO REPRODUCIBLE EN ESTA UBICACIÓN (Chrome no restauró)';
      else if (state !== 'DETECTADA' && state !== 'REGISTRADA') problems += 1;
      say(`[${suite}] ${name}: ${state} (${describeRun(result)})`);
      if (!result.closed) say('  No se pudo confirmar el cierre de los procesos');
      if (state !== 'DETECTADA') {
        result.failed.forEach((item) => say(`  ✖ ${item}`));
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
say(`Resultado: ${problems === 0 ? 'todas detectadas' : `${problems} problema(s)`}`);
say(`Registros: ${runsDir}`);
if (recording) writeFileSync(path.join(runsDir, 'esperados.json'), `${JSON.stringify(recorded, null, 2)}\n`);
copyFileSync(summary, path.join(project, '.test-logs', 'roturas-ultima-corrida.txt'));
process.exit(problems === 0 ? 0 : 1);
