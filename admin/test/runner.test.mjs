// Verifica el corredor con suites simuladas: clasificación, límite sobre todo el árbol de procesos
// y conservación de la salida. No necesita Worker, Chrome ni red.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { COMPLETED, FAILED, INTERRUPTED, NOT_RUN, TIMED_OUT, classify, judge, runSuite } from '../../scripts/run-tests.mjs';

const temp = mkdtempSync(path.join(os.tmpdir(), 'jf-corredor-'));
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

const HEADER = "import { describe, test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
let number = 0;
const run = (body, total, options = {}) => {
  number += 1;
  const file = `caso-${number}.test.mjs`;
  writeFileSync(path.join(temp, file), `${HEADER}${body}`);
  return runSuite({ files: [file], total, cwd: temp, runDir: path.join(temp, `corrida-${number}`), limitMs: 20_000, ...options });
};

test('Una suite que pasa entera queda COMPLETADA', async () => {
  const result = await run("test('uno', () => {});\ntest('dos', () => {});\n", 2);
  assert.equal(result.state, COMPLETED);
  assert.equal(result.exit, 0);
  assert.deepEqual(result.failed, []);
});

test('Un fallo real queda FALLÓ, con el nombre de cada prueba, también dentro de grupos', async () => {
  const result = await run("describe('grupo', () => { test('anidada', () => assert.equal(1, 2)); test('bien', () => {}); });\ntest('suelta', () => assert.equal(1, 2));\n", 3);
  assert.equal(result.state, FAILED);
  assert.equal(result.exit, 1);
  assert.deepEqual(result.failed, ['anidada', 'suelta']);
});

test('Una suite que muere al arrancar queda SIN EJECUTAR y su salida se conserva', async () => {
  const result = await run("console.error('motivo de la caída');\nprocess.exit(1);\n", 5);
  assert.equal(result.state, NOT_RUN);
  assert.match(readFileSync(result.outputFile, 'utf8'), /motivo de la caída/);
});

test('Una suite con menos pruebas que las esperadas queda SIN EJECUTAR aunque falle una', async () => {
  const result = await run("test('uno', () => assert.equal(1, 2));\n", 2);
  assert.equal(result.state, NOT_RUN);
});

test('Una prueba omitida no permite dar la suite por completada', async () => {
  const result = await run("test('uno', () => {});\ntest('dos', { skip: true }, () => {});\n", 2);
  assert.equal(result.state, NOT_RUN);
});

test('Una prueba individual cortada por tiempo queda TIEMPO AGOTADO, no FALLÓ', async () => {
  const result = await run("test('lenta', () => new Promise((done) => setTimeout(done, 3000)));\ntest('rota', () => assert.equal(1, 2));\n", 2, { testLimitMs: 300 });
  assert.equal(result.state, TIMED_OUT);
});

// Desprendidos a propósito: en Windows, un hijo normal muere con su padre aunque no se cierre el árbol
test('El límite cierra hijos y nietos desprendidos, y la corrida queda TIEMPO AGOTADO', async () => {
  const pids = path.join(temp, 'pids.json');
  const result = await run(`
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
test('colgada', async () => {
  const grandchild = "setInterval(() => {}, 1000)";
  const child = spawn(process.execPath, ['-e', \`
    const { spawn } = require('node:child_process');
    const last = spawn(process.execPath, ['-e', \${JSON.stringify(grandchild)}], { stdio: 'ignore', detached: true });
    process.send(last.pid);
    setInterval(() => {}, 1000);
  \`], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true });
  child.once('message', (pid) => writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid, child.pid, pid])));
  await new Promise(() => setInterval(() => {}, 1000));
});
`, 1, { limitMs: 3000 });
  assert.equal(result.state, TIMED_OUT);
  assert.equal(result.closed, true);
  assert.ok(result.seconds < 15, `tardó ${result.seconds} s`);
  assert.ok(existsSync(pids), 'la prueba simulada no llegó a arrancar sus procesos');
  const processes = JSON.parse(readFileSync(pids, 'utf8'));
  assert.equal(processes.length, 3);
  assert.ok(await waitUntil(() => !processes.some(alive), 8000), `siguen vivos: ${processes.filter(alive)}`);
});

test('Un salto del reloj corta la corrida y queda INTERRUPCIÓN DEL SISTEMA', async () => {
  const begun = Date.now();
  const now = () => { const real = Date.now(); return real - begun > 1000 ? real + 3_600_000 : real; };
  const result = await run("test('colgada', () => new Promise(() => setInterval(() => {}, 1000)));\n", 1, { now, gapMs: 30_000, limitMs: 7_200_000 });
  assert.equal(result.state, INTERRUPTED);
});

test('La clasificación prioriza la interrupción y el corte sobre cualquier fallo', () => {
  const finished = { exit: 1, signal: null, pass: 18, fail: 1, cancelled: 0, skipped: 0, todo: 0, total: 19, timedOut: false, interrupted: false, testTimedOut: false };
  assert.equal(classify(finished), FAILED);
  assert.equal(classify({ ...finished, timedOut: true }), TIMED_OUT);
  assert.equal(classify({ ...finished, testTimedOut: true }), TIMED_OUT);
  assert.equal(classify({ ...finished, interrupted: true, timedOut: true }), INTERRUPTED);
  assert.equal(classify({ ...finished, signal: 'SIGTERM' }), NOT_RUN);
  assert.equal(classify({ ...finished, exit: null }), NOT_RUN);
  assert.equal(classify({ ...finished, cancelled: 1 }), NOT_RUN);
});

test('Una rotura solo cuenta como detectada si fallan exactamente las pruebas esperadas', () => {
  const failedRun = { state: FAILED, failed: ['a', 'b'] };
  assert.equal(judge(failedRun, ['a', 'b']), 'DETECTADA');
  assert.equal(judge(failedRun, ['a']), 'FALLOS DISTINTOS A LOS ESPERADOS');
  assert.equal(judge(failedRun, ['a', 'b', 'c']), 'FALLOS DISTINTOS A LOS ESPERADOS');
  assert.equal(judge(failedRun, undefined), 'SIN LISTA DE ESPERADOS');
  assert.equal(judge({ state: COMPLETED, failed: [] }, ['a']), 'NO DETECTADA');
  for (const state of [TIMED_OUT, NOT_RUN, INTERRUPTED]) {
    assert.equal(judge({ state, failed: ['a', 'b'] }, ['a', 'b']), `INVÁLIDA: ${state}`);
  }
});
