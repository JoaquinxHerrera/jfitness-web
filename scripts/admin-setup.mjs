// Crea las credenciales locales del panel en admin/.dev.vars. Se ejecuta en tu terminal:
// la contraseña se genera acá, se muestra una sola vez y en el archivo queda solo su hash.
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { randomBytes } from 'node:crypto';
import { hashPassword, randomHex } from '../admin/src/crypto.ts';

const target = new URL('../admin/.dev.vars', import.meta.url);
const reset = process.argv.includes('--reset');

if (!process.stdin.isTTY) {
  console.error('Ejecutá este comando en tu propia terminal: necesita que escribas tu email.');
  process.exit(1);
}
if (existsSync(target) && !reset) {
  console.error('El panel ya está configurado. Para generar credenciales nuevas: npm run admin:setup -- --reset');
  process.exit(1);
}

const prompt = createInterface({ input: process.stdin, output: process.stdout });
const email = (await prompt.question('Email autorizado para el panel: ')).trim().toLowerCase();
prompt.close();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Email no válido. No se guardó nada.');
  process.exit(1);
}

const password = randomBytes(18).toString('base64url');
const salt = randomHex(16);
const lines = {
  AUTH_MODE: 'local',
  LOCAL_DEV_MARKER: 'jfitness-local-only',
  ADMIN_EMAIL: email,
  ADMIN_PASSWORD_SALT: salt,
  ADMIN_PASSWORD_HASH: await hashPassword(password, salt),
  SESSION_SECRET: randomHex(),
};
writeFileSync(target, `${Object.entries(lines).map(([key, value]) => `${key}=${value}`).join('\n')}\n`, { mode: 0o600 });
chmodSync(target, 0o600);

console.log('\nPanel configurado. Guardá esta contraseña en tu gestor: no se vuelve a mostrar.\n');
console.log(`  Email:      ${email}`);
console.log(`  Contraseña: ${password}\n`);
console.log('Para iniciar: npm run admin:dev  y abrí http://127.0.0.1:4322/login');
