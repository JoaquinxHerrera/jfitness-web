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
import { analyzeNetLog } from './network-check.mjs';
import { BLOCKED_CODE, GUARD_URL } from './network-guard.mjs';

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
startWatchdog(h.stateDir, h.logFile);
writeFileSync(${JSON.stringify(info)}, JSON.stringify({ child: child.pid, dir: h.stateDir, log: h.logFile }));
setInterval(() => {}, 1000);
`);
  const runner = spawn(process.execPath, [file], { stdio: 'ignore' });
  assert.ok(await waitUntil(() => existsSync(info) && readFileSync(info, 'utf8').length > 0, 10000));
  await sleep(1000);
  return { runner, ...JSON.parse(readFileSync(info, 'utf8')) };
}

test('Matar solo el proceso de prueba no deja procesos ni datos, y queda anotado en su registro', async () => {
  const { runner, child, dir, log } = await launchVictim('solo-proceso');
  assert.ok(alive(child));
  runner.kill('SIGKILL');
  assert.ok(await waitUntil(() => !alive(child), 8000), 'el proceso hijo sigue vivo');
  assert.ok(await waitUntil(() => !existsSync(dir), 8000), 'la carpeta temporal sigue existiendo');
  assert.ok(await waitUntil(() => existsSync(log) && readFileSync(log, 'utf8').includes('terminó sin hacer su limpieza (cierre abrupto)'), 5000), 'el guardián no lo anotó');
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

// 192.0.2.1 es del rango reservado para documentación: no se enruta en internet. Las búsquedas de
// nombres van a un servidor DNS en un puerto local cerrado, por si la guardia fallara
test('La guardia de red bloquea y registra lo externo, deja pasar 127.0.0.1 y pasa a los procesos hijos', async () => {
  const log = path.join(temp, 'red.ndjson');
  const script = `
import dgram from 'node:dgram'; import dns from 'node:dns'; import http from 'node:http'; import net from 'node:net'; import { execFileSync } from 'node:child_process';
const result = {};
const attempt = async (name, action) => { try { await action(); result[name] = 'pasó'; } catch (error) { result[name] = error.code ?? error.cause?.code ?? error.message; } };
await attempt('tcp', () => new Promise((ok, fail) => net.connect(80, '192.0.2.1').on('connect', ok).on('error', fail)));
await attempt('fetch', () => fetch('http://192.0.2.1/', { signal: AbortSignal.timeout(3000) }));
await attempt('lookup', () => dns.promises.lookup('192.0.2.1'));
const resolver = new dns.promises.Resolver(); resolver.setServers(['127.0.0.1:9']);
await attempt('resolver', () => resolver.resolve4('ejemplo.invalid'));
await attempt('udp', () => new Promise((ok, fail) => { const socket = dgram.createSocket('udp4'); socket.send('x', 9, '192.0.2.1', (error) => { socket.close(); error ? fail(error) : ok(); }); }));
const server = http.createServer((request, response) => response.end('ok')).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
await attempt('local', async () => { if ((await (await fetch('http://127.0.0.1:' + server.address().port)).text()) !== 'ok') throw new Error('respuesta inesperada'); });
server.close();
result.hijo = execFileSync(process.execPath, ['-e', "require('node:net').connect(80, '192.0.2.1').on('error', (error) => console.log(error.code))"], { encoding: 'utf8' }).trim();
console.log(JSON.stringify(result));`;
  const output = execFileSync(process.execPath, [`--import=${GUARD_URL}`, '--input-type=module', '-e', script], { env: { ...process.env, NETWORK_GUARD_LOG: log }, encoding: 'utf8', timeout: 30_000 });
  const result = JSON.parse(output.trim().split('\n').at(-1));
  for (const name of ['tcp', 'fetch', 'lookup', 'resolver', 'udp', 'hijo']) assert.equal(result[name], BLOCKED_CODE, name);
  assert.equal(result.local, 'pasó');
  const entries = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(entries.length, 6);
  assert.ok(entries.every((entry) => ['192.0.2.1', 'ejemplo.invalid'].includes(entry.host)));
});

const NETLOG_TYPES = { TCP_CONNECT_ATTEMPT: 1, UDP_CONNECT: 2, UDP_BYTES_SENT: 3, HOST_RESOLVER_MANAGER_JOB: 4, URL_REQUEST_START_JOB: 5, REQUEST_ALIVE: 6 };
const netLog = (events) => JSON.stringify({ constants: { logEventTypes: NETLOG_TYPES, netError: { ERR_PROXY_CONNECTION_FAILED: -130 } }, events: events.map(([type, source, params, phase = 0]) => ({ type: NETLOG_TYPES[type], source: { id: source }, params, phase })) });

test('El net-log de Chrome separa conexiones externas de sondas sin envío y solicitudes detenidas', () => {
  const file = path.join(temp, 'netlog.json');
  writeFileSync(file, netLog([
    ['TCP_CONNECT_ATTEMPT', 1, { address: '127.0.0.1:48751' }],
    ['TCP_CONNECT_ATTEMPT', 2, { address: '8.8.8.8:443' }],
    ['UDP_CONNECT', 3, { address: '[2001:4860:4860::8888]:443' }],
    ['UDP_CONNECT', 4, { address: '192.0.2.1:53' }],
    ['UDP_BYTES_SENT', 4, { byte_count: 40 }],
    ['HOST_RESOLVER_MANAGER_JOB', 5, { address_list: ['93.184.216.34:0'] }],
    ['HOST_RESOLVER_MANAGER_JOB', 6, { address_list: ['127.0.0.1:0'] }],
    ['URL_REQUEST_START_JOB', 7, { url: 'https://update.googleapis.com/service?clave=1' }],
    ['REQUEST_ALIVE', 7, { net_error: -130 }, 2],
    ['URL_REQUEST_START_JOB', 8, { url: 'http://127.0.0.1:48751/login' }],
  ]));
  const result = analyzeNetLog(file);
  assert.deepEqual(result.violations.sort(), ['datos UDP enviados a 192.0.2.1:53', 'intento TCP a 8.8.8.8:443', 'nombre externo resuelto a 93.184.216.34']);
  assert.deepEqual(result.probes, ['[2001:4860:4860::8888]:443']);
  assert.deepEqual(result.blockedRequests, [{ url: 'https://update.googleapis.com/service', error: 'ERR_PROXY_CONNECTION_FAILED' }]);
});

test('Un net-log cortado se lee igual, y uno ilegible o ausente invalida la corrida', () => {
  const cut = path.join(temp, 'netlog-cortado.json');
  writeFileSync(cut, `${netLog([['TCP_CONNECT_ATTEMPT', 1, { address: '127.0.0.1:1' }]]).slice(0, -2)},\n`);
  assert.deepEqual(analyzeNetLog(cut).violations, []);
  const broken = path.join(temp, 'netlog-roto.json');
  writeFileSync(broken, '{"constants": ');
  assert.match(analyzeNetLog(broken).violations[0], /no se pudo leer/);
  assert.match(analyzeNetLog(path.join(temp, 'no-existe.json')).violations[0], /no se encontró/);
});

test('La carpeta temporal queda dentro del proyecto y fuera de Git', () => {
  const ignored = execFileSync('git', ['check-ignore', '.test-state-x-1/a', '.test-logs/a.log'], { cwd: root, encoding: 'utf8' });
  assert.equal(ignored.trim().split(/\r?\n/).length, 2);
});
