// Verifica la infraestructura de pruebas: límites de tiempo, registro y limpieza ante cortes.
// Usa procesos de Node simulados: no necesita Worker, Chrome ni red.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHarness, killTree, root, sweepStaleState } from './harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const temp = mkdtempSync(path.join(os.tmpdir(), 'jf-harness-'));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitUntil = async (check, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(100);
  }
  return check();
};

// Proceso que queda colgado para siempre
const hanging = () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: process.platform !== 'win32', stdio: 'ignore' });
  child.unref();
  return child.pid;
};

// Programa de prueba que usa el harness y queda a la espera de que lo corten
const script = (name, body) => {
  const file = path.join(temp, name);
  const url = new URL('harness.mjs', `file:///${here.replaceAll('\\', '/')}/`).href;
  writeFileSync(file, `import { createHarness } from ${JSON.stringify(url)};\n${body}`);
  return file;
};

test('Un comando colgado se corta en su límite, sin esperar indefinidamente', () => {
  const started = Date.now();
  assert.throws(() => execFileSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 700, killSignal: 'SIGKILL' }));
  assert.ok(Date.now() - started < 5000);
});

test('Una etapa fallida deja el error completo en el registro', async () => {
  const harness = createHarness({ suite: 'unidad', port: 48761, inspectorPort: 48762 });
  await assert.rejects(harness.stage('etapa de prueba', async () => { throw new Error('detalle del error'); }), /detalle del error/);
  const log = readFileSync(harness.logFile, 'utf8');
  assert.match(log, /ETAPA FALLIDA: etapa de prueba/);
  assert.match(log, /detalle del error/);
  assert.match(log, /harness\.test\.mjs/);
  rmSync(harness.logFile, { force: true });
});

test('Un puerto ocupado detiene el arranque con un error claro, sin reintentar', async () => {
  const blocker = net.createServer().listen(48763, '127.0.0.1');
  await new Promise((resolve) => blocker.once('listening', resolve));
  const harness = createHarness({ suite: 'puerto', port: 48763, inspectorPort: 48764 });
  await assert.rejects(harness.prepare(), /48763 está ocupado/);
  blocker.close();
  rmSync(harness.logFile, { force: true });
});

// Programa que arranca como una prueba real y escribe sus datos para que el test lo corte
async function launchVictim(name) {
  const info = path.join(temp, `${name}.json`);
  const file = script(`${name}.mjs`, `
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { startWatchdog } from ${JSON.stringify(new URL('harness.mjs', `file:///${here.replaceAll('\\', '/')}/`).href)};
const h = createHarness({ suite: ${JSON.stringify(name)}, port: 48765, inspectorPort: 48766 });
mkdirSync(h.stateDir, { recursive: true });
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform !== 'win32' });
h.track(child.pid);
startWatchdog(h.stateDir);
writeFileSync(${JSON.stringify(info)}, JSON.stringify({ child: child.pid, dir: h.stateDir, log: h.logFile }));
setInterval(() => {}, 1000);
`);
  const runner = spawn(process.execPath, [file], { stdio: 'ignore' });
  assert.ok(await waitUntil(() => existsSync(info) && readFileSync(info, 'utf8').length > 0, 10000));
  await sleep(1000);
  return { runner, ...JSON.parse(readFileSync(info, 'utf8')) };
}

test('Matar solo el proceso de prueba no deja procesos ni datos', async () => {
  const { runner, child, dir, log } = await launchVictim('solo-proceso');
  assert.ok(alive(child));
  runner.kill('SIGKILL');
  assert.ok(await waitUntil(() => !alive(child), 8000), 'el proceso hijo sigue vivo');
  assert.ok(await waitUntil(() => !existsSync(dir), 8000), 'la carpeta temporal sigue existiendo');
  rmSync(log, { force: true });
});

test('Matar el árbol completo no deja procesos ni datos', async () => {
  const { runner, child, dir, log } = await launchVictim('arbol');
  assert.ok(alive(child));
  killTree(runner.pid);
  assert.ok(await waitUntil(() => !alive(child), 8000), 'el proceso hijo sigue vivo');
  assert.ok(await waitUntil(() => !existsSync(dir), 8000), 'la carpeta temporal sigue existiendo');
  rmSync(log, { force: true });
});

test('La limpieza normal cierra los procesos registrados', async () => {
  const harness = createHarness({ suite: 'normal', port: 48767, inspectorPort: 48768 });
  mkdirSync(harness.stateDir, { recursive: true });
  const pid = hanging();
  harness.track(pid);
  await harness.close();
  assert.ok(await waitUntil(() => !alive(pid), 5000));
  assert.equal(existsSync(harness.stateDir), false);
  rmSync(harness.logFile, { force: true });
});

test('Las carpetas de corridas terminadas se eliminan, las de procesos vivos no', () => {
  const stale = path.join(root, '.test-state-vieja-999999');
  const live = path.join(root, `.test-state-viva-${process.ppid}`);
  mkdirSync(stale, { recursive: true });
  mkdirSync(live, { recursive: true });
  sweepStaleState();
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(live), true);
  rmSync(live, { recursive: true, force: true });
});

test('Una carpeta que no se puede borrar se informa y no frena a las demás', () => {
  const base = mkdtempSync(path.join(temp, 'barrido-'));
  for (const name of ['.test-state-trabada-999997', '.test-state-libre-999996']) mkdirSync(path.join(base, name));
  const remove = (target, options) => {
    if (target.includes('trabada')) throw Object.assign(new Error('bloqueada'), { code: 'EPERM' });
    rmSync(target, options);
  };
  assert.deepEqual(sweepStaleState({ dir: base, remove }), [{ name: '.test-state-trabada-999997', code: 'EPERM' }]);
  assert.equal(existsSync(path.join(base, '.test-state-libre-999996')), false);
  assert.equal(existsSync(path.join(base, '.test-state-trabada-999997')), true);
});

test('En Windows, una carpeta anterior bloqueada no impide arrancar la suite y se borra en la próxima', async () => {
  const stale = path.join(root, '.test-state-bloqueada-999998');
  const file = path.join(stale, 'abierto.sqlite');
  mkdirSync(stale, { recursive: true });
  writeFileSync(file, 'x');
  // Otro proceso abre el archivo sin compartirlo, como workerd mientras se cierra
  const holder = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${file}', 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('abierto'); Start-Sleep 120`], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve, reject) => {
      holder.stdout.on('data', (chunk) => { if (String(chunk).includes('abierto')) resolve(); });
      holder.once('exit', () => reject(new Error('no se pudo bloquear el archivo')));
    });
    const harness = createHarness({ suite: 'bloqueo', port: 48769, inspectorPort: 48770 });
    assert.match(readFileSync(harness.logFile, 'utf8'), /carpeta de una corrida anterior bloqueada \(E[A-Z]+\), queda para la próxima: \.test-state-bloqueada-999998/);
    assert.equal(existsSync(file), true);
    rmSync(harness.logFile, { force: true });
  } finally {
    killTree(holder.pid);
  }
  assert.ok(await waitUntil(() => { sweepStaleState(); return !existsSync(stale); }, 10000), 'la carpeta sigue existiendo');
});

test('La carpeta temporal queda dentro del proyecto y fuera de Git', () => {
  const ignored = execFileSync('git', ['check-ignore', '.test-state-x-1/a', '.test-logs/a.log'], { cwd: root, encoding: 'utf8' });
  assert.equal(ignored.trim().split(/\r?\n/).length, 2);
});
