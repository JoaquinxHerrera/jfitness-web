// Build de producción reproducible (etapa G, momento 3). NO despliega.
//
// 1. Exige el árbol de trabajo limpio: el build corresponde exactamente a un commit. Con --borrador se
//    permite un árbol con cambios para revisar, y el resultado queda marcado como no apto para desplegar.
// 2. Compila en una copia aislada del commit (git worktree en una carpeta temporal, con node_modules
//    enlazado). Esa copia no tiene .dev.vars ni .env (Git los ignora), así que el plugin de Cloudflare no
//    tiene variables locales que copiar a dist/. El build corre con un entorno sin credenciales.
// 3. Falla si dist/ tiene un .dev.vars*, un .env* o un texto con forma de credencial.
// 4. Compara dist/server/wrangler.json con wrangler.jsonc: D1 y KV reales, dominio propio, sin workers.dev
//    ni URL de versión, observabilidad, sin R2 y sin vars. Revisa también admin/wrangler.jsonc y el perfil
//    de operación local.
// 5. wrangler deploy --dry-run de los dos Workers, con --config explícito (nunca el puntero
//    .wrangler/deploy/config.json, que el build de las pruebas puede cambiar).
// 6. Borra la copia, salvo con --conservar (para inspeccionarla; un despliegue futuro usaría esa misma copia).
// Uso: node scripts/build-produccion.mjs [--borrador] [--conservar]
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSecrets } from '../admin/test/store-build.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const draft = args.has('--borrador');
const keep = args.has('--conservar');
const PLACEHOLDER = /^0+(-0+)*$|^0{31}[12]$/;
const CREDENTIAL = [/APP_USR-\d{6,}-\d{6}-[0-9a-f]{20,}/, /TEST-\d{6,}-\d{6}-[0-9a-f]{20,}/, /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{8,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8' }).trim();

// JSON con comentarios de línea, como los wrangler.jsonc del proyecto
function readJsonc(file) {
  const text = readFileSync(file, 'utf8');
  let out = '';
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      out += char;
      if (char === '\\') out += text[(index += 1)];
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      out += '\n';
    } else out += char;
  }
  return JSON.parse(out);
}

// Entorno sin credenciales: solo lo que necesitan Node, Astro y Wrangler para compilar
function cleanEnv(tempDir) {
  const keepNames = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'];
  const env = {};
  for (const name of keepNames) if (process.env[name] !== undefined) env[name] = process.env[name];
  return { ...env, TEMP: tempDir, TMP: tempDir, ASTRO_TELEMETRY_DISABLED: '1', WRANGLER_SEND_METRICS: 'false', CI: '1' };
}

function walkFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walkFiles(full);
    return [full];
  });
}

const sameIds = (a = [], b = [], key) => JSON.stringify(a.map((item) => [item.binding, item[key]]).sort()) === JSON.stringify(b.map((item) => [item.binding, item[key]]).sort());

// Revisa una configuración de Worker contra lo que exige la etapa G
function checkWorkerConfig(label, config, source) {
  check(config.workers_dev === false, `${label}: workers_dev tiene que ser false`);
  check(config.preview_urls === false, `${label}: preview_urls tiene que ser false`);
  check(config.observability?.enabled === true, `${label}: falta observability.enabled`);
  check(!(config.r2_buckets ?? []).length, `${label}: todavía tiene R2`);
  const d1 = config.d1_databases ?? [];
  check(d1.length === 1 && d1[0].binding === 'DB' && !PLACEHOLDER.test(d1[0].database_id ?? ''), `${label}: D1 sin el ID real`);
  check(sameIds(d1, source.d1_databases, 'database_id'), `${label}: el ID de D1 no coincide con ${source.label}`);
  const kv = config.kv_namespaces ?? [];
  check(kv.length === 2 && kv.every((item) => ['FILES', 'MEDIA'].includes(item.binding) && !PLACEHOLDER.test(item.id ?? '')), `${label}: KV sin los ID reales de FILES y MEDIA`);
  check(new Set(kv.map((item) => item.id)).size === kv.length, `${label}: FILES y MEDIA tienen que ser namespaces distintos`);
  check(sameIds(kv, source.kv_namespaces, 'id'), `${label}: los ID de KV no coinciden con ${source.label}`);
}

let workdir = null;
let exitCode = 0;
try {
  // 1. Árbol de trabajo
  const pending = git('status', '--porcelain');
  if (pending && !draft) throw new Error('El árbol de trabajo tiene cambios sin commit. Para un build de producción tiene que estar limpio (o usar --borrador solo para revisar).');
  const commit = git('rev-parse', '--short', 'HEAD');

  // 2. Copia aislada del commit
  const base = mkdtempSync(path.join(tmpdir(), 'jfitness-build-'));
  workdir = path.join(base, 'copia');
  git('worktree', 'add', '--detach', workdir, 'HEAD');
  if (draft) {
    // Borrador: se agregan encima los cambios del árbol de trabajo, nunca los archivos ignorados
    const changed = git('ls-files', '--modified', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
    for (const file of changed) {
      if (!existsSync(path.join(root, file))) continue;
      mkdirSync(path.dirname(path.join(workdir, file)), { recursive: true });
      copyFileSync(path.join(root, file), path.join(workdir, file));
    }
    for (const file of git('ls-files', '--deleted', '-z').split('\0').filter(Boolean)) rmSync(path.join(workdir, file), { force: true });
  }
  symlinkSync(path.join(root, 'node_modules'), path.join(workdir, 'node_modules'), 'junction');
  const before = findSecrets(workdir);
  if (before.length) throw new Error(`La copia tiene archivos de credenciales: ${before.map((file) => path.relative(workdir, file)).join(', ')}`);

  const tempDir = path.join(base, 'tmp');
  mkdirSync(tempDir);
  const env = cleanEnv(tempDir);
  const node = (script, scriptArgs) => execFileSync(process.execPath, [script, ...scriptArgs], { cwd: workdir, env, stdio: 'pipe', encoding: 'utf8', timeout: 300_000 });

  // Compilación de la tienda
  node(path.join(workdir, 'node_modules', 'astro', 'bin', 'astro.mjs'), ['build']);
  const dist = path.join(workdir, 'dist');

  // 3. Credenciales en dist/
  const secretFiles = findSecrets(dist);
  check(!secretFiles.length, `dist/ tiene archivos de credenciales: ${secretFiles.map((file) => path.relative(dist, file)).join(', ')}`);
  for (const file of walkFiles(dist)) {
    if (statSync(file).size > 20 * 1024 * 1024) continue;
    const text = readFileSync(file, 'latin1');
    const found = CREDENTIAL.find((pattern) => pattern.test(text));
    check(!found, `dist/${path.relative(dist, file)} tiene un texto con forma de credencial (${found})`);
  }

  // 4. Configuraciones
  const storeSource = { ...readJsonc(path.join(workdir, 'wrangler.jsonc')), label: 'wrangler.jsonc' };
  const built = JSON.parse(readFileSync(path.join(dist, 'server', 'wrangler.json'), 'utf8'));
  check(built.name === storeSource.name, 'dist: el nombre del Worker no coincide');
  checkWorkerConfig('dist/server/wrangler.json', built, storeSource);
  check(JSON.stringify(built.routes) === JSON.stringify([{ pattern: 'jotafitness.com.ar', custom_domain: true }]), 'dist: la única ruta tiene que ser el dominio propio jotafitness.com.ar');
  check(!Object.keys(built.vars ?? {}).length, 'dist: no puede tener vars (los valores de producción van como secretos)');
  // Sin registros de invocación ni trazas en la tienda: guardarían los encabezados (la cookie del cierre)
  check(built.observability?.logs?.invocation_logs === false, 'dist: la tienda tiene que tener observability.logs.invocation_logs = false');
  check(built.observability?.traces?.enabled === false, 'dist: la tienda tiene que tener observability.traces.enabled = false');

  const admin = readJsonc(path.join(workdir, 'admin', 'wrangler.jsonc'));
  checkWorkerConfig('admin/wrangler.jsonc', admin, storeSource);
  check(!(admin.routes ?? []).length && !admin.route, 'admin/wrangler.jsonc: el panel no puede tener rutas');
  check(JSON.stringify(admin.triggers?.crons) === JSON.stringify(['*/15 * * * *']), 'admin/wrangler.jsonc: falta el Cron cada 15 minutos');
  check(!Object.keys(admin.vars ?? {}).length, 'admin/wrangler.jsonc: no puede tener vars');

  const operation = readJsonc(path.join(workdir, 'admin', 'wrangler.operacion.jsonc'));
  check(operation.vars?.OPERACION_LOCAL && operation.vars?.AUTH_MODE === 'local', 'admin/wrangler.operacion.jsonc: falta OPERACION_LOCAL o AUTH_MODE local');
  check(!operation.triggers, 'admin/wrangler.operacion.jsonc: no puede tener Cron');
  check(!(operation.routes ?? []).length && operation.workers_dev === false && operation.preview_urls === false, 'admin/wrangler.operacion.jsonc: no puede tener direcciones públicas');
  check([...(operation.d1_databases ?? []), ...(operation.kv_namespaces ?? [])].every((item) => item.remote === true), 'admin/wrangler.operacion.jsonc: D1 y KV tienen que ser remotos');
  check(sameIds(operation.d1_databases, storeSource.d1_databases, 'database_id') && sameIds(operation.kv_namespaces, storeSource.kv_namespaces, 'id'), 'admin/wrangler.operacion.jsonc: los ID no coinciden con wrangler.jsonc');
  // Los bindings remotos usan preview_* si existen: el perfil de operación no puede tenerlos
  check([...(operation.d1_databases ?? []), ...(operation.kv_namespaces ?? [])].every((item) => item.preview_database_id === undefined && item.preview_id === undefined),
    'admin/wrangler.operacion.jsonc: no puede tener ID locales (preview_*)');

  // 5. --dry-run con configuración explícita (no sube nada)
  if (!failures.length) {
    const wrangler = path.join(workdir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    node(wrangler, ['deploy', '--dry-run', '--config', path.join(dist, 'server', 'wrangler.json'), '--outdir', path.join(base, 'dry-run', 'tienda')]);
    node(wrangler, ['deploy', '--dry-run', '--config', path.join(workdir, 'admin', 'wrangler.jsonc'), '--outdir', path.join(base, 'dry-run', 'panel')]);
    for (const dir of ['tienda', 'panel']) {
      const left = findSecrets(path.join(base, 'dry-run', dir));
      check(!left.length, `dry-run de ${dir}: tiene archivos de credenciales`);
    }
  }

  if (failures.length) {
    exitCode = 1;
    console.log(JSON.stringify({ resultado: 'FALLÓ', commit, borrador: draft, problemas: failures }, null, 2));
  } else {
    console.log(JSON.stringify({
      resultado: draft ? 'BORRADOR: correcto, pero no apto para desplegar (árbol con cambios)' : 'correcto',
      commit, borrador: draft,
      tienda: { config: path.join(dist, 'server', 'wrangler.json'), d1: built.d1_databases[0].database_id, kv: built.kv_namespaces.map((item) => `${item.binding}=${item.id}`), rutas: built.routes },
      panel: { config: path.join(workdir, 'admin', 'wrangler.jsonc'), cron: admin.triggers.crons },
      dry_run: 'tienda y panel sin errores',
      copia: keep ? workdir : 'borrada',
    }, null, 2));
  }
} catch (error) {
  exitCode = 1;
  const detail = error?.stderr ? String(error.stderr).split('\n').filter((line) => !/token|secret|password/i.test(line)).slice(-25).join('\n') : '';
  console.log(JSON.stringify({ resultado: 'FALLÓ', error: error instanceof Error ? error.message.split('\n')[0] : String(error), detalle: detail }, null, 2));
} finally {
  if (workdir && !keep) {
    // Primero se quita el enlace a node_modules, para que borrar la copia nunca entre en el original
    const link = path.join(workdir, 'node_modules');
    try {
      if (lstatSync(link, { throwIfNoEntry: false })) {
        try { unlinkSync(link); } catch { rmdirSync(link); }
      }
    } catch (error) {
      console.error('No se pudo quitar el enlace a node_modules; la copia no se borra:', workdir);
      process.exitCode = 1;
      workdir = null;
    }
    if (workdir) {
      try { git('worktree', 'remove', '--force', workdir); } catch { /* se informa abajo si quedó */ }
      git('worktree', 'prune');
      rmSync(path.dirname(workdir), { recursive: true, force: true });
    }
  }
  process.exitCode = process.exitCode || exitCode;
}
