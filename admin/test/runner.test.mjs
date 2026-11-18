// Verifica el corredor con suites simuladas: clasificación, límite sobre todo el árbol de procesos
// y conservación de la salida. No necesita Worker, Chrome ni red.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { PRODUCT_MUTATIONS } from '../../scripts/product-mutations.mjs';
import { COMPLETED, EXTERNAL, FAILED, INTERRUPTED, NOT_RUN, STARTUP_FAILURE, TIMED_OUT, classify, describeStartup, durationWarning, judge, mergeRuns, runSuite, windowsEvents } from '../../scripts/run-tests.mjs';

const temp = mkdtempSync(path.join(os.tmpdir(), 'jf-corredor-'));
const project = new URL('../../', import.meta.url);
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

test('Una suite que muere al arrancar queda FALLA DE ARRANQUE y su salida se conserva', async () => {
  const result = await run("console.error('motivo de la caída');\nprocess.exit(1);\n", 5);
  assert.equal(result.state, STARTUP_FAILURE);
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

test('Un nombre que termina con un tiempo entre paréntesis se conserva entero', async () => {
  const result = await run("test('nombre (5ms)', () => assert.equal(1, 2));\n", 1);
  assert.equal(result.state, FAILED);
  assert.deepEqual(result.failed, ['nombre (5ms)']);
});

test('Dos pruebas con el mismo nombre se cuentan las dos y la rotura no se puede juzgar', async () => {
  const result = await run("describe('a', () => { test('igual', () => assert.equal(1, 2)); });\ndescribe('b', () => { test('igual', () => {}); });\n", 2);
  assert.equal(result.state, FAILED);
  assert.deepEqual(result.failed, ['igual']);
  assert.deepEqual(result.repeated, ['igual']);
  assert.equal(judge(result, ['igual']), 'INVÁLIDA: NOMBRE DE PRUEBA REPETIDO');
});

test('Lo que imprime una prueba no cambia los totales', async () => {
  const result = await run("test('imprime', () => { console.log('ℹ pass 2'); console.log('ℹ fail 0'); });\ntest('rota', () => assert.equal(1, 2));\n", 2);
  assert.equal(result.state, FAILED);
  assert.equal(result.pass, 1);
  assert.equal(result.fail, 1);
});

test('Un error que menciona "test timed out" es un fallo común, no un tiempo agotado', async () => {
  const result = await run("test('menciona', () => { throw new Error('test timed out en otra parte'); });\n", 1);
  assert.equal(result.state, FAILED);
  assert.equal(result.reasons[0].reason, 'test timed out en otra parte');
});

test('Un archivo que muere sin informar pruebas queda FALLA DE ARRANQUE con su código de salida', async () => {
  const result = await run('process.exit(7);\n', 3);
  assert.equal(result.state, STARTUP_FAILURE);
  assert.equal(result.crashes.length, 1);
  assert.equal(result.crashes[0].exitCode, 7);
  assert.equal(result.startup[0].exitCode, 7);
  assert.equal(judge(result, ['x']), `INVÁLIDA: ${STARTUP_FAILURE}`);
  const events = readFileSync(path.join(path.dirname(result.outputFile), 'eventos-windows.txt'), 'utf8');
  assert.doesNotMatch(events, /No se pudo leer/);
  assert.equal(result.evidence.windowsError, null);
});

// Como en las suites reales: un before general que falla se informa una vez por grupo
test('Un Worker que no arranca deja una sola FALLA DE ARRANQUE con su código, también en hexadecimal', async () => {
  const harness = new URL('./harness.mjs', import.meta.url).href;
  const result = await run(`import { before } from 'node:test';\nimport { InfrastructureError } from ${JSON.stringify(harness)};\nbefore(() => { throw new InfrastructureError('Falló la etapa "iniciar Worker": El Worker terminó antes de arrancar, código 3221226505'); });\ndescribe('g', () => { test('x', () => {}); });\ndescribe('h', () => { test('y', () => {}); });\n`, 2);
  assert.equal(result.state, STARTUP_FAILURE);
  assert.equal(result.startup.length, 1);
  assert.equal(result.startup[0].exitCode, '3221226505');
  assert.match(describeStartup(result)[0], /código 3221226505, 0xC0000409/);
});

test('Leer el registro de eventos de Windows sin eventos no es un error', () => {
  const { events, error } = windowsEvents(Date.now() + 3_600_000);
  assert.equal(error, process.platform === 'win32' ? null : 'no es Windows');
  assert.deepEqual(events, []);
});

test('Una falla al detener el Worker no es una falla de arranque', async () => {
  const harness = new URL('./harness.mjs', import.meta.url).href;
  const result = await run(`import { after } from 'node:test';\nimport { InfrastructureError } from ${JSON.stringify(harness)};\ndescribe('g', () => { after(() => { throw new InfrastructureError('Falló la etapa "detener Worker": el puerto sigue abierto'); }); test('x', () => {}); });\n`, 1);
  assert.notEqual(result.state, STARTUP_FAILURE);
  assert.deepEqual(result.startup, []);
});

test('Una prueba que falla por la infraestructura no cuenta como detección', async () => {
  const harness = new URL('./harness.mjs', import.meta.url).href;
  const result = await run(`import { InfrastructureError } from ${JSON.stringify(harness)};\ntest('rota', () => { throw new InfrastructureError('Wrangler cerró'); });\n`, 1);
  assert.equal(result.state, FAILED);
  assert.deepEqual(result.infrastructure, ['rota']);
  assert.equal(judge(result, ['rota']), 'INVÁLIDA: ERROR DE INFRAESTRUCTURA');
});

test('Un fallo en la preparación de un grupo deja la suite SIN EJECUTAR', async () => {
  const result = await run("import { before } from 'node:test';\ndescribe('g', () => { before(() => { throw new Error('preparación rota'); }); test('x', () => {}); });\n", 1);
  assert.equal(result.state, NOT_RUN);
  assert.ok(result.reasons.some((item) => item.failureType === 'hookFailed' && item.reason === 'preparación rota'));
});

// 192.0.2.1 es del rango reservado para documentación: no se enruta en internet
test('Un intento de conexión externa deja la suite como CONEXIÓN EXTERNA aunque todo pase', async () => {
  const result = await run("import net from 'node:net';\ntest('sale', () => new Promise((done) => net.connect(80, '192.0.2.1').on('error', done)));\n", 1);
  assert.equal(result.state, EXTERNAL);
  assert.equal(result.pass, 1);
  assert.deepEqual(result.network.node.map((item) => item.host), ['192.0.2.1']);
  assert.equal(judge({ ...result, state: EXTERNAL }, ['sale']), `INVÁLIDA: ${EXTERNAL}`);
});

test('Un informe de Chrome con una conexión externa también invalida la suite', async () => {
  const runDir = path.join(temp, 'corrida-chrome');
  const file = path.join(temp, 'chrome.test.mjs');
  writeFileSync(file, `${HEADER}import { writeFileSync } from 'node:fs';\ntest('escribe', () => writeFileSync(${JSON.stringify(path.join(runDir, 'red-chrome.json'))}, JSON.stringify({ violations: ['intento TCP a 8.8.8.8:443'], probes: [], blockedRequests: [] })));\n`);
  const result = await runSuite({ files: ['chrome.test.mjs'], total: 1, cwd: temp, runDir, limitMs: 20_000 });
  assert.equal(result.state, EXTERNAL);
  assert.deepEqual(result.network.chrome.violations, ['intento TCP a 8.8.8.8:443']);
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
  assert.equal(classify({ ...finished, external: 1, timedOut: true }), EXTERNAL);
  assert.equal(classify({ ...finished, startup: [{ reason: 'x' }] }), STARTUP_FAILURE);
  assert.equal(classify({ ...finished, startup: [{ reason: 'x' }], timedOut: true }), TIMED_OUT);
  assert.equal(classify({ ...finished, exit: 0, fail: 0, pass: 19, external: 2 }), EXTERNAL);
  assert.equal(classify({ ...finished, signal: 'SIGTERM' }), NOT_RUN);
  assert.equal(classify({ ...finished, exit: null }), NOT_RUN);
  assert.equal(classify({ ...finished, cancelled: 1 }), NOT_RUN);
});

test('Las partes de una suite se unen: una parte inválida invalida todo y los nombres se cruzan entre partes', () => {
  const part = (state, failed, names) => ({ state, failed, names, infrastructure: [], startup: [], network: { node: [] }, pass: 1, fail: failed.length, cancelled: 0, seconds: 1, exit: failed.length ? 1 : 0, closed: true, outputFile: state });
  const bien = mergeRuns([part(COMPLETED, [], ['a']), part(FAILED, ['b'], ['b']), part(COMPLETED, [], ['c'])]);
  assert.equal(bien.state, FAILED);
  assert.deepEqual(bien.failed, ['b']);
  assert.equal(bien.exit, '0/1/0');
  assert.equal(mergeRuns([part(FAILED, ['b'], ['b']), part(STARTUP_FAILURE, [], []), part(TIMED_OUT, [], [])]).state, STARTUP_FAILURE);
  assert.equal(mergeRuns([part(COMPLETED, [], ['a']), part(COMPLETED, [], ['b'])]).state, COMPLETED);
  const cruzados = mergeRuns([part(FAILED, ['igual'], ['igual']), part(COMPLETED, [], ['igual'])]);
  assert.deepEqual(cruzados.repeated, ['igual']);
  assert.equal(judge(cruzados, ['igual']), 'INVÁLIDA: NOMBRE DE PRUEBA REPETIDO');
});

test('El aviso de duración aparece pasado un tercio del límite, sin cambiar el resultado', () => {
  assert.equal(durationWarning({ seconds: 100 }), null);
  assert.match(durationWarning({ seconds: 101 }), /más de un tercio de su límite de 300 s/);
  assert.match(durationWarning({ seconds: 11 }, 30_000), /límite de 30 s/);
  const result = { state: COMPLETED, seconds: 250 };
  durationWarning(result);
  assert.equal(result.state, COMPLETED);
});

// Si cambia el código o el nombre de una prueba, la lista queda vieja: esto lo muestra antes de
// una corrida de roturas de horas
test('Las roturas de productos aplican sobre el código actual y sus pruebas esperadas existen', () => {
  const expected = JSON.parse(readFileSync(new URL('scripts/mutations-expected.json', project), 'utf8'));
  const names = (files) => new Set(files.flatMap((file) => [...readFileSync(new URL(`admin/test/${file}`, project), 'utf8').matchAll(/^\s*test\((['"])(.*?)\1/gm)].map((match) => match[2])));
  const productTests = names(['products.test.mjs', 'product-forms.test.mjs', 'product-status.test.mjs', 'product-rules.test.mjs', 'product-covers.test.mjs', 'media.test.mjs', 'product-files.test.mjs', 'files.test.mjs', 'store.test.mjs', 'cart.test.mjs', 'checkout.test.mjs', 'checkout-return.test.mjs']);
  const problems = [];
  for (const [name, file, target] of PRODUCT_MUTATIONS) {
    const times = readFileSync(new URL(file, project), 'utf8').replaceAll('\r\n', '\n').split(target).length - 1;
    if (times !== 1) problems.push(`${name}: el texto aparece ${times} veces en ${file}`);
    const list = expected[`products|${name}`];
    if (!list?.length) problems.push(`${name}: sin lista de esperados`);
    for (const item of list ?? []) if (!productTests.has(item)) problems.push(`${name}: no existe la prueba "${item}"`);
  }
  const browserTests = names(['browser.test.mjs']);
  for (const [key, list] of Object.entries(expected).filter(([key]) => key.startsWith('browser|'))) {
    for (const item of list) if (!browserTests.has(item)) problems.push(`${key}: no existe la prueba "${item}"`);
  }
  assert.deepEqual(problems, []);
  assert.equal(PRODUCT_MUTATIONS.length, 118);
});

test('Una rotura solo cuenta como detectada si fallan exactamente las pruebas esperadas', () => {
  const failedRun = { state: FAILED, failed: ['a', 'b'] };
  assert.equal(judge(failedRun, ['a', 'b']), 'DETECTADA');
  assert.equal(judge(failedRun, ['a']), 'FALLOS DISTINTOS A LOS ESPERADOS');
  assert.equal(judge(failedRun, ['a', 'b', 'c']), 'FALLOS DISTINTOS A LOS ESPERADOS');
  assert.equal(judge(failedRun, undefined), 'SIN LISTA DE ESPERADOS');
  assert.equal(judge({ ...failedRun, infrastructure: ['a'] }, ['a', 'b']), 'INVÁLIDA: ERROR DE INFRAESTRUCTURA');
  assert.equal(judge({ ...failedRun, repeated: ['b'] }, ['a', 'b']), 'INVÁLIDA: NOMBRE DE PRUEBA REPETIDO');
  assert.equal(judge({ ...failedRun, repeated: ['c'] }, ['a', 'b']), 'DETECTADA');
  assert.equal(judge({ state: COMPLETED, failed: [] }, ['a']), 'NO DETECTADA');
  for (const state of [TIMED_OUT, NOT_RUN, INTERRUPTED]) {
    assert.equal(judge({ state, failed: ['a', 'b'] }, ['a', 'b']), `INVÁLIDA: ${state}`);
  }
});

// La compilación de la tienda copia .dev.vars a <salida>/server: las pruebas lo borran y las roturas no lo copian
test('Las carpetas de prueba y la copia de roturas no conservan credenciales', async () => {
  const { cpSync, mkdirSync } = await import('node:fs');
  const { findSecrets, isSecretFile, removeSecrets } = await import('./store-build.mjs');
  const dir = path.join(temp, 'credenciales');
  const files = ['server/.dev.vars', 'server/.dev.vars.production', 'admin/.dev.vars', '.env', '.env.local', 'server/index.mjs', 'server/wrangler.json', 'client/vars.js', '.gitignore'];
  for (const file of files) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), 'x');
  }
  const kept = ['server/index.mjs', 'server/wrangler.json', 'client/vars.js', '.gitignore'];
  const copy = path.join(temp, 'credenciales-copia');
  cpSync(dir, copy, { recursive: true, filter: (source) => !isSecretFile(source) });
  assert.deepEqual(findSecrets(copy), []);
  for (const file of kept) assert.ok(existsSync(path.join(copy, file)), file);
  assert.equal(removeSecrets(dir), 5);
  assert.deepEqual(findSecrets(dir), []);
  for (const file of kept) assert.ok(existsSync(path.join(dir, file)), file);
});
