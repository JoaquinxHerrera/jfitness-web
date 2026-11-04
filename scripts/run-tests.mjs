// Corredor único de pruebas: aplica el límite de tiempo a todo el árbol de procesos, guarda la salida
// completa y clasifica cada corrida. Sin reintentos: una corrida inválida se informa como inválida.
// Uso: npm run test:all
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killTree, root } from '../admin/test/harness.mjs';

export const COMPLETED = 'COMPLETADA';
export const FAILED = 'FALLÓ';
export const TIMED_OUT = 'TIEMPO AGOTADO';
export const NOT_RUN = 'SIN EJECUTAR';
export const INTERRUPTED = 'INTERRUPCIÓN DEL SISTEMA';

export const SUITES = {
  harness: { files: ['admin/test/harness.test.mjs', 'admin/test/runner.test.mjs'], total: 20 },
  security: { files: ['admin/test/security.test.mjs'], total: 69 },
  browser: { files: ['admin/test/browser.test.mjs'], total: 22 },
  // Cada parte de productos levanta su Worker y tiene su propio límite: las pruebas nuevas van a
  // una parte nueva en lugar de alargar estas
  products: { files: ['admin/test/products.test.mjs'], total: 22 },
  'product-forms': { files: ['admin/test/product-forms.test.mjs'], total: 28 },
  'product-status': { files: ['admin/test/product-status.test.mjs'], total: 16 },
  'product-rules': { files: ['admin/test/product-rules.test.mjs'], total: 17 },
};

const RUN_LIMIT_MS = 5 * 60_000;
const TEST_LIMIT_MS = 120_000;
const CLOCK_GAP_MS = 30_000; // el reloj avanzó sin que el proceso corriera: la computadora se suspendió
const TICK_MS = 200;
const STOP_MS = 15_000;

let active = null;
export const stopActive = () => { if (active) killTree(active.pid); };

export const runDirectory = (name) =>
  path.join(root, '.test-logs', 'corridas', `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);

// Un fallo solo vale si la corrida terminó sola y ejecutó todas las pruebas
export function classify({ timedOut, interrupted, exit, signal, pass, fail, cancelled, skipped, todo, total, testTimedOut }) {
  if (interrupted) return INTERRUPTED;
  if (timedOut || testTimedOut) return TIMED_OUT;
  const complete = signal === null && pass + fail === total && cancelled === 0 && skipped === 0 && todo === 0;
  if (complete && exit === 0 && fail === 0) return COMPLETED;
  if (complete && exit === 1 && fail > 0) return FAILED;
  return NOT_RUN;
}

// Una rotura solo cuenta si la corrida es válida y fallaron exactamente las pruebas esperadas
export function judge(run, expected) {
  if (run.state === COMPLETED) return 'NO DETECTADA';
  if (run.state !== FAILED) return `INVÁLIDA: ${run.state}`;
  if (!expected) return 'SIN LISTA DE ESPERADOS';
  return JSON.stringify(run.failed) === JSON.stringify([...expected].sort()) ? 'DETECTADA' : 'FALLOS DISTINTOS A LOS ESPERADOS';
}

const parse = (output) => {
  const count = (key) => Number(output.match(new RegExp(`^ℹ ${key} (\\d+)`, 'm'))?.[1] ?? -1);
  const failures = output.split('✖ failing tests:')[1] ?? '';
  return {
    pass: count('pass'), fail: count('fail'), cancelled: count('cancelled'), skipped: count('skipped'), todo: count('todo'),
    failed: [...new Set([...failures.matchAll(/^✖ (.+?) \(\d+(?:\.\d+)?ms\)/gm)].map((match) => match[1]))].sort(),
    testTimedOut: failures.includes('test timed out'),
  };
};

export function runSuite({ files, total, runDir, cwd = root, limitMs = RUN_LIMIT_MS, testLimitMs = TEST_LIMIT_MS, gapMs = CLOCK_GAP_MS, now = Date.now }) {
  mkdirSync(runDir, { recursive: true });
  const outputFile = path.join(runDir, 'salida.txt');
  const output = openSync(outputFile, 'w');
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', TEST_LOG_DIR: runDir };
  delete env.NODE_TEST_CONTEXT;
  const started = now();
  // La salida va directo a un archivo: queda completa aunque el proceso muera
  const child = spawn(process.execPath, ['--test', '--test-reporter=spec', '--test-concurrency=1', `--test-timeout=${testLimitMs}`, ...files], {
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
      const parsed = parse(readFileSync(outputFile, 'utf8'));
      const state = classify({ timedOut, interrupted, exit, signal, total, ...parsed });
      const { testTimedOut, ...result } = parsed;
      resolve({ state, exit, signal, closed, seconds: Math.round((now() - started) / 1000), outputFile, ...result });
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
