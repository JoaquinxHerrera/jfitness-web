// Corredor único de pruebas: aplica el límite de tiempo a todo el árbol de procesos, guarda la salida
// completa y clasifica cada corrida. Sin reintentos: una corrida inválida se informa como inválida.
// Uso: npm run test:all
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InfrastructureError, killTree, root } from '../admin/test/harness.mjs';

export const COMPLETED = 'COMPLETADA';
export const FAILED = 'FALLÓ';
export const TIMED_OUT = 'TIEMPO AGOTADO';
export const NOT_RUN = 'SIN EJECUTAR';
export const INTERRUPTED = 'INTERRUPCIÓN DEL SISTEMA';
export const EXTERNAL = 'CONEXIÓN EXTERNA';
export const STARTUP_FAILURE = 'FALLA DE ARRANQUE';

export const SUITES = {
  harness: { files: ['admin/test/harness.test.mjs', 'admin/test/runner.test.mjs'], total: 39 },
  security: { files: ['admin/test/security.test.mjs'], total: 69 },
  browser: { files: ['admin/test/browser.test.mjs'], total: 24 },
  // Cada parte de productos levanta su propio Worker y tiene su propio límite. Una parte puede sumar
  // pruebas mientras tarde menos de un tercio de su límite; si lo pasa, el corredor avisa y las
  // pruebas nuevas van a una parte nueva
  products: { files: ['admin/test/products.test.mjs'], total: 22 },
  'product-forms': { files: ['admin/test/product-forms.test.mjs'], total: 28 },
  'product-status': { files: ['admin/test/product-status.test.mjs'], total: 16 },
  'product-rules': { files: ['admin/test/product-rules.test.mjs'], total: 17 },
  'product-covers': { files: ['admin/test/product-covers.test.mjs'], total: 16 },
  // Sin Worker: fallas simuladas del depósito y de la base al cambiar una portada, qué cuenta como
  // portada y las condiciones del SQL contra SQLite en memoria
  'product-media': { files: ['admin/test/media.test.mjs'], total: 9 },
  'product-files': { files: ['admin/test/product-files.test.mjs'], total: 11 },
  // Sin Worker: validación de la subida de PDF, conteo de bytes, fallas simuladas y condiciones del SQL
  'product-files-unit': { files: ['admin/test/files.test.mjs'], total: 13 },
  // La tienda compilada desde el código actual: catálogo, ficha, portadas públicas y PDFs privados
  store: { files: ['admin/test/store.test.mjs'], total: 8 },
  // Carrito y pedido pendiente sobre la tienda compilada: precios de la base, sin duplicados, todo o nada
  cart: { files: ['admin/test/cart.test.mjs'], total: 8 },
  // Paso al pago con Mercado Pago simulado: preferencia, fallas, retornos verificados y credenciales
  checkout: { files: ['admin/test/checkout.test.mjs'], total: 11 },
  // Límite de consultas del retorno sobre la tienda compilada (parte nueva: checkout pasa de un tercio)
  'checkout-return': { files: ['admin/test/checkout-return.test.mjs'], total: 3 },
  // Sin Worker: migración 0005, confirmación de pagos, estado del pedido y límites del retorno
  payments: { files: ['admin/test/payments.test.mjs'], total: 18 },
  // Etapa B, sin Worker: plazos, firma y bandeja de avisos, y la corrida del Cron (reservas, presupuesto, hora límite)
  reconcile: { files: ['admin/test/reconcile.test.mjs'], total: 16 },
  // Etapa B: la ruta de avisos sobre la tienda compilada
  notify: { files: ['admin/test/notify.test.mjs'], total: 3 },
  // Etapa B: el Cron en el Worker real del panel (wrangler dev --test-scheduled); desde D2.2, también su fase de emails
  cron: { files: ['admin/test/cron-worker.test.mjs'], total: 3 },
  // Etapa C, sin Worker: firma y comparación, cookie, revocación, límite del canje, migración 0006 y quién descarga
  access: { files: ['admin/test/access.test.mjs'], total: 13 },
  // Etapa C: canje, página y descargas sobre la tienda compilada, con un PDF y un secreto sintéticos
  downloads: { files: ['admin/test/downloads.test.mjs'], total: 10 },
  // Etapa D2.1, sin Worker: núcleo del envío de emails con Resend simulado (creación y cierre, reserva,
  // clasificación, calendario, cancelación y datos guardados)
  email: { files: ['admin/test/email.test.mjs'], total: 20 },
  // Etapa D2.2, sin Worker: email después de confirmar un pago y fase de emails del Cron (presupuesto,
  // hora límite, pausa, reintentos y recuperaciones trabadas)
  'email-queue': { files: ['admin/test/email-queue.test.mjs'], total: 8 },
  // Etapa D2.2: retorno y aviso sobre la tienda compilada, con el email aparte contra Resend simulado
  'email-worker': { files: ['admin/test/email-worker.test.mjs'], total: 3 },
  // Etapa D2.3, sin Worker: /mis-compras (límites de solicitudes, contenido y cupos del envío, solicitud
  // completa y sin reintentos)
  recovery: { files: ['admin/test/recovery.test.mjs'], total: 10 },
  // Etapa D2.3: /mis-compras sobre la tienda compilada, con Resend simulado y el canje del enlace
  'recovery-worker': { files: ['admin/test/recovery-worker.test.mjs'], total: 2 },
  // Etapa E1, sin Worker: Cloudflare Access en el panel (validación del token y el panel en modo Access)
  'admin-access': { files: ['admin/test/admin-access.test.mjs'], total: 10 },
  // Etapas E2 a E4, sin Worker: pedidos, revisión, avisos, emails, reenvío, revocación, bloqueo,
  // restitución por contracargo y la migración 0009
  orders: { files: ['admin/test/orders.test.mjs'], total: 13 },
  // Botón de arrepentimiento, sin Worker: migración 0010, registro y código, límites, email con Resend
  // simulado (un solo intento) y la vista de solo lectura del panel
  withdrawal: { files: ['admin/test/withdrawal.test.mjs'], total: 8 },
  // Botón de arrepentimiento sobre la tienda compilada: botón visible, enlaces legales, aviso del carrito y
  // la solicitud completa con Resend simulado
  'withdrawal-worker': { files: ['admin/test/withdrawal-worker.test.mjs'], total: 2 },
};

const RUN_LIMIT_MS = 5 * 60_000;
const TEST_LIMIT_MS = 120_000;
const CLOCK_GAP_MS = 30_000; // el reloj avanzó sin que el proceso corriera: la computadora se suspendió
const TICK_MS = 200;
const STOP_MS = 15_000;

let active = null;
export const stopActive = () => { if (active) killTree(active.pid); };

// Solo informativo: nunca cambia el resultado de una corrida
export const durationWarning = ({ seconds }, limitMs = RUN_LIMIT_MS) =>
  seconds > limitMs / 3000 ? `Aviso: tardó ${seconds} s, más de un tercio de su límite de ${limitMs / 1000} s. Las pruebas nuevas de esta parte deberían ir a una parte nueva.` : null;

export const runDirectory = (name) =>
  path.join(root, '.test-logs', 'corridas', `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);

// Un fallo solo vale si la corrida terminó sola, arrancó, ejecutó todas las pruebas y no intentó
// salir a la red. Una falla de arranque no se repite sola: se informa con su evidencia
export function classify({ timedOut, interrupted, external = 0, startup = [], exit, signal, pass, fail, cancelled, skipped, todo, total, testTimedOut }) {
  if (interrupted) return INTERRUPTED;
  if (external > 0) return EXTERNAL;
  if (timedOut) return TIMED_OUT;
  if (startup.length) return STARTUP_FAILURE;
  if (testTimedOut) return TIMED_OUT;
  const complete = signal === null && pass + fail === total && cancelled === 0 && skipped === 0 && todo === 0;
  if (complete && exit === 0 && fail === 0) return COMPLETED;
  if (complete && exit === 1 && fail > 0) return FAILED;
  return NOT_RUN;
}

// Una rotura solo cuenta si la corrida es válida y fallaron exactamente las pruebas esperadas, por
// el código y no por la infraestructura, y si ningún nombre en juego se repite: con un nombre
// repetido no se sabe cuál de las dos pruebas falló
export function judge(run, expected) {
  if (run.state === COMPLETED) return 'NO DETECTADA';
  if (run.state !== FAILED) return `INVÁLIDA: ${run.state}`;
  if (run.infrastructure?.length) return 'INVÁLIDA: ERROR DE INFRAESTRUCTURA';
  if (!expected) return 'SIN LISTA DE ESPERADOS';
  if ([...run.failed, ...expected].some((name) => run.repeated?.includes(name))) return 'INVÁLIDA: NOMBRE DE PRUEBA REPETIDO';
  return JSON.stringify(run.failed) === JSON.stringify([...expected].sort()) ? 'DETECTADA' : 'FALLOS DISTINTOS A LOS ESPERADOS';
}

// Une las corridas de varias partes de una misma suite: la primera parte inválida invalida todo,
// y los nombres repetidos se buscan entre todas las partes
export function mergeRuns(parts) {
  const invalid = parts.find((part) => part.state !== COMPLETED && part.state !== FAILED);
  const failed = parts.flatMap((part) => part.failed).sort();
  const seen = new Map();
  for (const name of parts.flatMap((part) => part.names ?? [])) seen.set(name, (seen.get(name) ?? 0) + 1);
  const sum = (key) => parts.reduce((total, part) => total + part[key], 0);
  return {
    state: invalid ? invalid.state : failed.length ? FAILED : COMPLETED,
    failed,
    infrastructure: parts.flatMap((part) => part.infrastructure ?? []),
    repeated: [...seen].filter(([, times]) => times > 1).map(([name]) => name),
    startup: parts.flatMap((part) => part.startup ?? []),
    evidence: parts.find((part) => part.evidence)?.evidence ?? null,
    network: { node: parts.flatMap((part) => part.network?.node ?? []), chrome: null },
    pass: sum('pass'), fail: sum('fail'), cancelled: sum('cancelled'), seconds: sum('seconds'),
    exit: parts.map((part) => part.exit).join('/'),
    closed: parts.every((part) => part.closed),
    outputFile: (invalid ?? parts.find((part) => part.failed.length) ?? parts[0]).outputFile,
  };
}

const REPORTER = pathToFileURL(fileURLToPath(new URL('./test-reporter.mjs', import.meta.url))).href;
const GUARD = new URL('../admin/test/network-guard.mjs', import.meta.url).href;

// Lo que cada capa vio de la red, por separado: la guardia de Node (intentos bloqueados) y el
// net-log de Chrome (solo en la suite que lo abre)
export function readNetwork(runDir) {
  const node = readEvents(path.join(runDir, 'red-node.ndjson'));
  const chromeFile = path.join(runDir, 'red-chrome.json');
  const chrome = existsSync(chromeFile) ? JSON.parse(readFileSync(chromeFile, 'utf8')) : null;
  return { node, chrome, external: node.length + (chrome?.violations.length ?? 0) };
}

export function describeNetwork({ node, chrome }) {
  const lines = [`Red, guardia de Node: ${node.length} intento(s) bloqueado(s)${node.length ? `: ${[...new Set(node.map((item) => `${item.api} ${item.host}${item.port ? `:${item.port}` : ''}`))].join(', ')}` : ''}`];
  if (chrome) {
    const unique = (items) => [...new Set(items)].join(', ');
    lines.push(`Red, net-log de Chrome: ${chrome.violations.length} conexión(es) externa(s)${chrome.violations.length ? `: ${unique(chrome.violations)}` : ''}`);
    lines.push(`  Aparte, sin invalidar: ${chrome.probes.length} socket(s) UDP conectados sin envío de datos${chrome.probes.length ? ` (${unique(chrome.probes)})` : ''}; ${chrome.blockedRequests.length} solicitud(es) internas de Chrome detenidas en el proxy local${chrome.blockedRequests.length ? ` (${unique(chrome.blockedRequests.map((item) => `${new URL(item.url).host} ${item.error}`))})` : ''}`);
  }
  return lines;
}

// La última línea puede quedar cortada si el proceso murió mientras escribía
export const readEvents = (file) =>
  (existsSync(file) ? readFileSync(file, 'utf8') : '').split('\n').flatMap((line) => {
    try { return line ? [JSON.parse(line)] : []; } catch { return []; }
  });

// Los totales salen del resumen final de Node, nunca del texto: lo que imprima una prueba no los
// cambia. Sin resumen (proceso cortado) quedan en -1 y la corrida no puede darse por completa
export function parse(events) {
  const counts = events.findLast((event) => event.type === 'summary' && !event.file)?.counts;
  const count = (key) => counts?.[key] ?? -1;
  // Los grupos que fallan solo porque falló una prueba interna no se cuentan aparte
  const failures = events.filter((event) => event.type === 'fail' && event.failureType !== 'subtestsFailed');
  const seen = new Map();
  for (const event of events) if (event.kind === 'test') seen.set(event.name, (seen.get(event.name) ?? 0) + 1);
  // Un archivo cuyo proceso terminó mal: Node lo informa como una prueba con su código de salida
  const ended = (event) => event.exitCode !== undefined || event.signal !== undefined;
  const crashes = failures.filter(ended).map(({ file, exitCode, signal }) => ({
    file, exitCode, signal, tests: events.filter((event) => event.kind === 'test' && event.file === file && !ended(event)).length,
  }));
  // Falla de arranque: una etapa de preparación de la infraestructura falló, o el proceso del
  // archivo terminó antes de informar una sola prueba. Node informa la misma falla del before
  // una vez por grupo: se cuenta una sola vez por archivo
  const startup = [...new Map([
    ...failures.filter((event) => event.failureType === 'hookFailed' && event.cause?.name === INFRASTRUCTURE && !STOP_STAGES.test(event.cause.message))
      .map(({ file, cause }) => ({ file, reason: cause.message, exitCode: cause.message.match(/código (-?\d+)/)?.[1] })),
    ...crashes.filter((crash) => crash.tests === 0)
      .map(({ file, exitCode, signal }) => ({ file, reason: 'el proceso de pruebas terminó antes de informar ninguna prueba', exitCode, signal })),
  ].map((item) => [`${item.file}|${item.reason}`, item])).values()];
  return {
    pass: count('passed'), fail: count('failed'), cancelled: count('cancelled'), skipped: count('skipped'), todo: count('todo'),
    failed: failures.map((event) => event.name).sort(),
    reasons: failures.map(({ name, path: group, failureType, cause }) => ({ name, group, failureType, reason: cause?.message ?? '' })),
    infrastructure: failures.filter((event) => event.cause?.name === INFRASTRUCTURE).map((event) => event.name),
    crashes,
    startup,
    names: [...seen.keys()],
    repeated: [...seen].filter(([, times]) => times > 1).map(([name]) => name),
    testTimedOut: failures.some((event) => event.failureType === 'testTimeoutFailure'),
  };
}

const INFRASTRUCTURE = new InfrastructureError().name;
// Etapas de cierre: si fallan, la suite ya corrió
const STOP_STAGES = /etapa "(detener Worker|cerrar Chrome|revisar la red de Chrome)"/;

// Errores de aplicaciones que Windows anotó desde que empezó la suite. Solo lectura. "Sin
// eventos" no es un error; no poder leer el registro sí, y se informa aparte
export function windowsEvents(since) {
  if (process.platform !== 'win32') return { events: [], error: 'no es Windows' };
  const command = `$found = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = [datetime]::Parse('${new Date(since - 60_000).toISOString()}') } -ErrorAction SilentlyContinue -ErrorVariable problems)
$real = @($problems | Where-Object { $_.FullyQualifiedErrorId -notmatch 'NoMatchingEventsFound' })
if ($real.Count) { 'ERROR ' + $real[0].ToString() }
$found | Where-Object { $_.ProviderName -match 'Application Error|Windows Error Reporting' } | ForEach-Object { 'EVENTO ' + $_.TimeCreated.ToString('o') + ' [' + $_.ProviderName + ' ' + $_.Id + '] ' + (($_.Message -split [Environment]::NewLine | Select-Object -First 8) -join ' | ') }`;
  try {
    const lines = execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8', timeout: 20_000 }).split(/\r?\n/);
    return { events: lines.filter((line) => line.startsWith('EVENTO ')).map((line) => line.slice(7)), error: lines.find((line) => line.startsWith('ERROR '))?.slice(6) ?? null };
  } catch (error) {
    return { events: [], error: error.message.split('\n')[0] };
  }
}

export const describeStartup = ({ startup = [], evidence }) => startup.flatMap(({ reason, exitCode, signal }, index) => [
  `Falla de arranque: ${reason}${exitCode !== undefined ? ` (código ${exitCode}${Number(exitCode) > 0xffff ? `, 0x${Number(exitCode).toString(16).toUpperCase()}` : ''})` : ''}${signal ? ` (señal ${signal})` : ''}`,
  ...(index === 0 && evidence ? [`  Evidencia: ${evidence.windowsError ? `no se pudo leer el registro de eventos de Windows (${evidence.windowsError})` : `${evidence.windowsEvents} evento(s) de error de Windows`}, en eventos-windows.txt; registros: ${evidence.files.join(', ') || 'ninguno'}`] : []),
]);

// Lo que quedó para entender una falla de arranque: registros de la suite y de Wrangler, informes
// de Node y eventos de Windows, guardados junto a la corrida
function startupEvidence(runDir, since) {
  const { events, error } = windowsEvents(since);
  writeFileSync(path.join(runDir, 'eventos-windows.txt'), `${error ? `No se pudo leer el registro de eventos: ${error}\n` : ''}${events.join('\n') || (error ? '' : 'Windows no anotó errores de aplicaciones en esa ventana')}\n`);
  const wranglerDir = path.join(runDir, 'wrangler');
  const files = [
    ...readdirSync(runDir).filter((name) => name.endsWith('.log') || name.startsWith('report.')).map((name) => path.join(runDir, name)),
    ...(existsSync(wranglerDir) ? readdirSync(wranglerDir).map((name) => path.join(wranglerDir, name)) : []),
  ];
  return { windowsEvents: events.length, windowsError: error, files };
}

export function runSuite({ files, total, runDir, cwd = root, limitMs = RUN_LIMIT_MS, testLimitMs = TEST_LIMIT_MS, gapMs = CLOCK_GAP_MS, now = Date.now }) {
  mkdirSync(runDir, { recursive: true });
  const outputFile = path.join(runDir, 'salida.txt');
  const eventsFile = path.join(runDir, 'resultados.ndjson');
  const output = openSync(outputFile, 'w');
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', TEST_LOG_DIR: runDir };
  delete env.NODE_TEST_CONTEXT;
  const guardFlag = `--import=${GUARD}`;
  if (!(env.NODE_OPTIONS ?? '').includes(guardFlag)) env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} ${guardFlag}`.trim();
  // Si un proceso Node muere por un error fatal, deja su informe junto a la corrida
  env.NODE_OPTIONS = `${env.NODE_OPTIONS} --report-on-fatalerror --report-directory=${runDir}`;
  env.NETWORK_GUARD_LOG = path.join(runDir, 'red-node.ndjson');
  const started = now();
  const startedAt = Date.now();
  // La salida va directo a un archivo: queda completa aunque el proceso muera. Los resultados que
  // se analizan van aparte, como eventos
  const reporters = ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${eventsFile}`];
  const child = spawn(process.execPath, ['--test', ...reporters, '--test-concurrency=1', `--test-timeout=${testLimitMs}`, ...files], {
    cwd, env, stdio: ['ignore', output, output], detached: process.platform !== 'win32',
  });
  closeSync(output);
  active = child;

  return new Promise((resolve) => {
    let timedOut = false;
    let interrupted = false;
    let last = started;
    let forced = null;
    let settled = false;

    const finish = (exit, signal, closed = true) => {
      if (settled) return;
      settled = true;
      clearInterval(clock);
      clearTimeout(forced);
      active = null;
      const parsed = parse(readEvents(eventsFile));
      const network = readNetwork(runDir);
      const state = classify({ timedOut, interrupted, external: network.external, exit, signal, total, ...parsed });
      const evidence = state === STARTUP_FAILURE ? startupEvidence(runDir, startedAt) : null;
      const { testTimedOut, ...result } = parsed;
      resolve({ state, exit, signal, closed, seconds: Math.round((now() - started) / 1000), outputFile, eventsFile, network, evidence, ...result });
    };
    const clock = setInterval(() => {
      const current = now();
      if (current - last > gapMs) interrupted = true;
      last = current;
      if (current - started > limitMs) timedOut = true;
      if (!timedOut && !interrupted) return;
      clearInterval(clock);
      killTree(child.pid);
      forced = setTimeout(() => finish(null, null, false), STOP_MS);
    }, TICK_MS);
    child.once('error', (error) => { appendFileSync(outputFile, `\nNo se pudo iniciar: ${error.message}\n`); finish(null, null); });
    child.once('exit', (exit, signal) => finish(exit, signal));
  });
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { stopActive(); process.exit(130); });
  const base = runDirectory('todas');
  let ok = true;
  for (const [name, suite] of Object.entries(SUITES)) {
    const result = await runSuite({ ...suite, runDir: path.join(base, name) });
    console.log(`[${name}] ${result.state} (pasan ${result.pass} de ${suite.total}, fallan ${result.fail}, cortadas ${result.cancelled}, salida ${result.exit}, ${result.seconds} s)`);
    result.failed.forEach((line) => console.log(`  ✖ ${line}`));
    describeStartup(result).forEach((line) => console.log(`  ${line}`));
    describeNetwork(result.network).forEach((line) => console.log(`  ${line}`));
    const warning = durationWarning(result);
    if (warning) console.log(`  ${warning}`);
    if (!result.closed) console.log('  No se pudo confirmar el cierre de los procesos');
    if (result.state !== COMPLETED) {
      console.log(`Registro: ${result.outputFile}`);
      ok = false;
      break;
    }
  }
  console.log(`Registros: ${base}`);
  process.exit(ok ? 0 : 1);
}
