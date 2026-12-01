// Infraestructura común de las pruebas: arranque del Worker con límites de tiempo, registro de
// etapas y limpieza garantizada. No reintenta nada: un fallo se informa tal como ocurrió.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../..', import.meta.url));

export const COMMAND_MS = 60_000;
export const SERVER_READY_MS = 45_000;
export const SERVER_STOP_MS = 10_000;
export const BROWSER_LAUNCH_MS = 30_000;
const LOGS_KEPT = 20;

const wranglerBin = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const wranglerVersion = JSON.parse(readFileSync(path.join(root, 'node_modules', 'wrangler', 'package.json'), 'utf8')).version;
// Sin red: sin métricas, sin el banner (consulta la última versión publicada) y sin descargar los
// datos de request.cf, que el panel no usa. Cada corrida tiene además su carpeta temporal con la
// consulta de versión ya respondida, para que tampoco salga en un camino de error
const wranglerEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', WRANGLER_HIDE_BANNER: 'true', CLOUDFLARE_CF_FETCH_ENABLED: 'false' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Falla de la infraestructura de pruebas (Wrangler, Worker, etapas), no del panel. El corredor la
// reconoce por el nombre: una rotura nunca se da por detectada por una prueba que falló así
export class InfrastructureError extends Error {
  name = 'ErrorDeInfraestructura';
}
const infrastructure = (message, error) =>
  error instanceof InfrastructureError ? error : Object.assign(new InfrastructureError(`${message}: ${error?.message ?? error}`, { cause: error }), { stdout: error?.stdout, stderr: error?.stderr });

export function killTree(pid) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15_000 });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // El proceso ya no existe
  }
}

const portOpen = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });

function pruneLogs(dir) {
  if (!existsSync(dir)) return;
  const logs = readdirSync(dir)
    .filter((name) => name.endsWith('.log'))
    .map((name) => ({ file: path.join(dir, name), time: statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  for (const { file } of logs.slice(LOGS_KEPT)) rmSync(file, { force: true });
}

// workerd puede escribir mientras se cierra y recrear la carpeta ya borrada: cada corrida quita
// las carpetas de corridas anteriores cuyo proceso dueño ya no existe. Windows puede tenerlas
// bloqueadas un momento más (workerd cerrándose, el guardián borrando a la vez): esas quedan para
// la próxima corrida y se informan, sin impedir esta, que usa su propia carpeta
export function sweepStaleState({ dir = root, remove = rmSync } = {}) {
  const kept = [];
  for (const name of readdirSync(dir)) {
    const owner = Number(name.match(/^\.test-state-.+-(\d+)$/)?.[1]);
    if (!owner || owner === process.pid) continue;
    try { process.kill(owner, 0); continue; } catch { /* el dueño ya no existe */ }
    try {
      remove(path.join(dir, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      kept.push({ name, code: error?.code ?? String(error) });
    }
  }
  return kept;
}

export function startWatchdog(stateDir, logFile) {
  spawn(process.execPath, [path.join(root, 'admin', 'test', 'watchdog.mjs'), String(process.pid), stateDir, ...(logFile ? [logFile] : [])], { detached: true, stdio: 'ignore', cwd: os.tmpdir() }).unref();
}

export function createHarness({ suite, port, inspectorPort }) {
  const stateDir = path.join(root, `.test-state-${suite}-${process.pid}`);
  const pidFile = path.join(stateDir, 'pids.json');
  const tempDir = path.join(stateDir, 'tmp');
  const logDir = process.env.TEST_LOG_DIR ?? path.join(root, '.test-logs');
  // Wrangler escribe un registro por comando, por omisión en la carpeta del usuario. Los comandos de
  // base no lo escriben; el del Worker queda junto al registro de la suite, para diagnosticar arranques
  const wranglerLogDir = path.join(logDir, 'wrangler');
  const env = { ...wranglerEnv, TEMP: tempDir, TMP: tempDir, WRANGLER_WRITE_LOGS: 'false' };
  const devEnv = { ...env, WRANGLER_WRITE_LOGS: 'true', WRANGLER_LOG_PATH: wranglerLogDir };
  mkdirSync(logDir, { recursive: true });
  pruneLogs(logDir);
  pruneLogs(wranglerLogDir);
  const logFile = path.join(logDir, `${suite}-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.log`);
  const started = Date.now();
  const tracked = new Set();
  let server = null;
  let cleaned = false;

  const log = (message) => {
    try { appendFileSync(logFile, `${String(Date.now() - started).padStart(7)}ms ${message}\n`); } catch { /* el registro no debe romper la limpieza */ }
  };
  for (const { name, code } of sweepStaleState()) log(`carpeta de una corrida anterior bloqueada (${code}), queda para la próxima: ${name}`);
  const errorDetail = (error) => [error?.stack ?? String(error), error?.stdout && `stdout: ${error.stdout}`, error?.stderr && `stderr: ${error.stderr}`].filter(Boolean).join('\n');
  const savePids = () => { if (existsSync(stateDir)) writeFileSync(pidFile, JSON.stringify([...tracked])); };
  const track = (pid) => { tracked.add(pid); savePids(); };
  const untrack = (pid) => { tracked.delete(pid); savePids(); };

  // Sincrónica: también corre al terminar el proceso, cuando ya no se puede esperar nada
  function cleanup(reason) {
    if (cleaned) return;
    cleaned = true;
    log(`limpieza: ${reason}`);
    for (const pid of tracked) killTree(pid);
    tracked.clear();
    try {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      log(`no se pudo borrar la carpeta temporal: ${errorDetail(error)}`);
    }
    log('limpieza terminada');
  }

  process.on('exit', (code) => { log(`proceso termina con código ${code}`); cleanup('fin del proceso'); });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { log(`señal ${signal}`); cleanup(signal); process.exit(130); });
  }
  process.on('uncaughtExceptionMonitor', (error) => log(`excepción no capturada:\n${errorDetail(error)}`));
  process.on('unhandledRejection', (error) => log(`promesa rechazada sin manejar:\n${errorDetail(error)}`));

  // Ejecuta una etapa dejando constancia de inicio, duración y error completo
  async function stage(name, action) {
    const begun = Date.now();
    log(`etapa: ${name}`);
    try {
      const result = await action();
      log(`etapa ok: ${name} (${Date.now() - begun} ms)`);
      return result;
    } catch (error) {
      log(`ETAPA FALLIDA: ${name} (${Date.now() - begun} ms)\n${errorDetail(error)}`);
      console.error(`[pruebas] Falló la etapa "${name}". Registro: ${logFile}`);
      throw infrastructure(`Falló la etapa "${name}"`, error);
    }
  }

  // Siempre contra la carpeta de esta corrida. Un objeto al final indica lo que recibe por la
  // entrada estándar ({ input }), por ejemplo un archivo para el depósito
  function wrangler(...args) {
    const { input } = typeof args.at(-1) === 'object' ? args.pop() : {};
    try {
      return execFileSync(process.execPath, [wranglerBin, ...args, '--config', 'admin/wrangler.jsonc', '--local', '--persist-to', stateDir], {
        cwd: root, env, stdio: 'pipe', encoding: 'utf8', timeout: COMMAND_MS, killSignal: 'SIGKILL', input,
      });
    } catch (error) {
      log(`wrangler ${args.slice(0, 3).join(' ')} falló:\n${errorDetail(error)}`);
      throw infrastructure(`Wrangler falló (${args.slice(0, 3).join(' ')})`, error);
    }
  }

  async function prepare() {
    await stage('verificar puertos libres', async () => {
      for (const item of [port, inspectorPort]) {
        if (await portOpen(item)) throw new Error(`El puerto ${item} está ocupado. No se continúa para no probar contra otro servidor.`);
      }
    });
    await stage('preparar carpeta y guardián', async () => {
      mkdirSync(stateDir, { recursive: true });
      savePids();
      startWatchdog(stateDir, logFile);
      mkdirSync(path.join(tempDir, 'update-check'), { recursive: true });
      writeFileSync(path.join(tempDir, 'update-check', 'wrangler-latest.json'), JSON.stringify({ latest: wranglerVersion, lastUpdate: Date.now() }));
    });
    await stage('aplicar migraciones', async () => wrangler('d1', 'migrations', 'apply', 'jfitness'));
  }

  async function stopServer() {
    if (!server) return;
    const current = server;
    server = null;
    await stage('detener Worker', async () => {
      killTree(current.pid);
      const deadline = Date.now() + SERVER_STOP_MS;
      while (current.exitCode === null && current.signalCode === null && Date.now() < deadline) await sleep(100);
      while (await portOpen(port)) {
        if (Date.now() >= deadline) throw new Error(`El puerto ${port} sigue abierto tras detener el Worker`);
        await sleep(100);
      }
      untrack(current.pid);
    });
  }

  // Por omisión el panel. La tienda compilada se levanta con su propia configuración, sobre la misma
  // carpeta de datos de esta corrida
  // args: argumentos extra de wrangler dev (por ejemplo --test-scheduled para disparar el Cron)
  async function startServer(vars, { config = 'admin/wrangler.jsonc', readyPath = '/login', args = [] } = {}) {
    await stopServer();
    await stage('iniciar Worker', async () => {
      const envFile = path.join(stateDir, 'test.env');
      writeFileSync(envFile, Object.entries(vars).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`).join('\n'));
      const output = openSync(logFile, 'a');
      // --infer-origin-from-routes=false: la tienda tiene su dominio en routes (etapa G); sin esto,
      // wrangler dev le mostraría ese dominio en vez de 127.0.0.1
      server = spawn(process.execPath, [wranglerBin, 'dev', '--config', config, '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspectorPort), '--persist-to', stateDir, '--env-file', envFile, '--no-show-interactive-dev-session', '--infer-origin-from-routes=false', ...args], {
        cwd: root, env: devEnv, stdio: ['ignore', output, output], detached: process.platform !== 'win32',
      });
      closeSync(output);
      track(server.pid);
      const current = server;
      const deadline = Date.now() + SERVER_READY_MS;
      while (Date.now() < deadline) {
        if (current.exitCode !== null) throw new Error(`El Worker terminó antes de arrancar, código ${current.exitCode}`);
        if (await portOpen(port)) {
          try { await fetch(`http://127.0.0.1:${port}${readyPath}`, { redirect: 'manual', signal: AbortSignal.timeout(5000) }); return; } catch { /* todavía no responde */ }
        }
        await sleep(250);
      }
      throw new Error(`El Worker no respondió en ${SERVER_READY_MS} ms`);
    });
  }

  async function close() {
    await stopServer().catch(() => {});
    cleanup('fin de las pruebas');
  }

  log(`suite ${suite}, proceso ${process.pid}, node ${process.version}, ${process.platform}`);
  return { stateDir, logFile, log, stage, track, untrack, wrangler, prepare, startServer, stopServer, close };
}
