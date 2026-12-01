// Generador de credenciales del panel (scripts/admin-setup.mjs), sin ejecutarlo: destino de cada modo,
// contenido de las líneas y que nunca pise un archivo existente. Todo se escribe en una carpeta temporal;
// nunca se toca admin/.dev.vars ni admin/.dev.vars.operacion.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { hashPassword } from '../src/crypto.ts';
import { credentialLines, DEV_TARGET, LOCAL_MARKER, OPERATION_TARGET, setupPlan, writeCredentials } from '../../scripts/admin-setup.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'jf-setup-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('Destino de cada modo', () => {
  test('Sin --operacion, admin/.dev.vars; con --operacion, solo admin/.dev.vars.operacion', () => {
    assert.ok(DEV_TARGET.endsWith(path.join('admin', '.dev.vars')));
    assert.ok(OPERATION_TARGET.endsWith(path.join('admin', '.dev.vars.operacion')));
    assert.deepEqual(setupPlan([]), { operation: false, reset: false, target: DEV_TARGET });
    assert.deepEqual(setupPlan(['--reset']), { operation: false, reset: true, target: DEV_TARGET });
    for (const argv of [['--operacion'], ['--operacion', '--reset'], ['--reset', '--operacion']]) {
      const plan = setupPlan(argv);
      assert.equal(plan.target, OPERATION_TARGET, argv.join(' '));
      assert.notEqual(plan.target, DEV_TARGET, argv.join(' '));
      assert.equal(plan.reset, argv.includes('--reset'));
    }
  });

  test('El modo operación no hace referencia a admin/.dev.vars: solo escribe su propio destino', () => {
    const source = readFileSync(new URL('../../scripts/admin-setup.mjs', import.meta.url), 'utf8');
    // Ninguna lectura de archivos en el script, y una sola escritura: la de writeCredentials sobre el destino
    assert.doesNotMatch(source, /readFileSync|existsSync|readFile\(/);
    assert.equal(source.match(/writeFileSync\(/g).length, 1);
    assert.match(source, /writeCredentials\(target, /);
  });
});

describe('Credenciales', () => {
  test('Operación: solo las cinco variables, sin AUTH_MODE, con hash verificable y secreto nuevo', async () => {
    const lines = await credentialLines('admin@example.com', 'contraseña-de-prueba', { operation: true });
    assert.deepEqual(Object.keys(lines), ['LOCAL_DEV_MARKER', 'ADMIN_EMAIL', 'ADMIN_PASSWORD_SALT', 'ADMIN_PASSWORD_HASH', 'SESSION_SECRET']);
    assert.equal(lines.LOCAL_DEV_MARKER, LOCAL_MARKER);
    assert.match(lines.ADMIN_PASSWORD_SALT, /^[0-9a-f]{32}$/);
    assert.match(lines.SESSION_SECRET, /^[0-9a-f]{64}$/);
    assert.equal(lines.ADMIN_PASSWORD_HASH, await hashPassword('contraseña-de-prueba', lines.ADMIN_PASSWORD_SALT));
    assert.ok(!Object.values(lines).includes('contraseña-de-prueba'), 'la contraseña no se guarda');
    const again = await credentialLines('admin@example.com', 'contraseña-de-prueba', { operation: true });
    assert.notEqual(again.SESSION_SECRET, lines.SESSION_SECRET);
    assert.notEqual(again.ADMIN_PASSWORD_SALT, lines.ADMIN_PASSWORD_SALT);
  });

  test('Desarrollo: las mismas variables más AUTH_MODE=local, como antes', async () => {
    const lines = await credentialLines('admin@example.com', 'x', { operation: false });
    assert.deepEqual(Object.keys(lines), ['AUTH_MODE', 'LOCAL_DEV_MARKER', 'ADMIN_EMAIL', 'ADMIN_PASSWORD_SALT', 'ADMIN_PASSWORD_HASH', 'SESSION_SECRET']);
    assert.equal(lines.AUTH_MODE, 'local');
  });
});

describe('Escritura', () => {
  test('Nunca pisa un archivo existente sin --reset; con --reset lo reemplaza', () => {
    const target = path.join(dir, '.dev.vars.operacion');
    writeCredentials(target, { A: '1' }, { reset: false });
    assert.equal(readFileSync(target, 'utf8'), 'A=1\n');
    assert.throws(() => writeCredentials(target, { A: '2' }, { reset: false }), { code: 'EEXIST' });
    assert.equal(readFileSync(target, 'utf8'), 'A=1\n', 'el existente queda igual');
    writeCredentials(target, { A: '3' }, { reset: true });
    assert.equal(readFileSync(target, 'utf8'), 'A=3\n');
  });

  test('Escribir el destino de operación no toca un .dev.vars vecino', () => {
    const dev = path.join(dir, '.dev.vars');
    writeFileSync(dev, 'ORIGINAL=1\n');
    writeCredentials(path.join(dir, 'otro.dev.vars.operacion'), { B: '1' }, { reset: false });
    assert.equal(readFileSync(dev, 'utf8'), 'ORIGINAL=1\n');
  });
});
