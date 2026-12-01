// Crea las credenciales locales del panel. Se ejecuta en tu terminal: la contraseña se genera acá, se
// muestra una sola vez y en el archivo queda solo su hash. No muestra la sal, el hash ni el secreto.
//
// - npm run admin:setup                      → admin/.dev.vars (desarrollo local)
// - npm run admin:setup -- --operacion       → admin/.dev.vars.operacion (operación local contra D1 y KV
//   de producción, etapa G). En este modo nunca lee ni toca admin/.dev.vars, y no incluye AUTH_MODE:
//   lo fija admin/wrangler.operacion.jsonc.
// Ninguno sobrescribe un archivo existente; para generar credenciales nuevas se agrega --reset.
import { randomBytes } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { hashPassword, randomHex } from '../admin/src/crypto.ts';

const adminDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'admin');
export const DEV_TARGET = path.join(adminDir, '.dev.vars');
export const OPERATION_TARGET = path.join(adminDir, '.dev.vars.operacion');
export const LOCAL_MARKER = 'jfitness-local-only';

export function setupPlan(argv) {
  const operation = argv.includes('--operacion');
  return { operation, reset: argv.includes('--reset'), target: operation ? OPERATION_TARGET : DEV_TARGET };
}

// Las líneas del archivo. La contraseña no se guarda: solo su hash con una sal nueva
export async function credentialLines(email, password, { operation }) {
  const salt = randomHex(16);
  return {
    ...(operation ? {} : { AUTH_MODE: 'local' }),
    LOCAL_DEV_MARKER: LOCAL_MARKER,
    ADMIN_EMAIL: email,
    ADMIN_PASSWORD_SALT: salt,
    ADMIN_PASSWORD_HASH: await hashPassword(password, salt),
    SESSION_SECRET: randomHex(),
  };
}

// Escribe solo el destino indicado. Sin reset, la apertura exclusiva ('wx') falla si el archivo ya
// existe, así nunca se pisa uno existente
export function writeCredentials(target, lines, { reset }) {
  writeFileSync(target, `${Object.entries(lines).map(([key, value]) => `${key}=${value}`).join('\n')}\n`, { mode: 0o600, flag: reset ? 'w' : 'wx' });
  chmodSync(target, 0o600);
}

async function main() {
  const { operation, reset, target } = setupPlan(process.argv.slice(2));
  const name = path.relative(path.dirname(adminDir), target);
  if (!process.stdin.isTTY) {
    console.error('Ejecutá este comando en tu propia terminal: necesita que escribas tu email.');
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
  try {
    writeCredentials(target, await credentialLines(email, password, { operation }), { reset });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    console.error(`${name} ya existe y no se modificó. Para generar credenciales nuevas: npm run admin:setup -- ${operation ? '--operacion ' : ''}--reset`);
    process.exit(1);
  }

  console.log(`\nCredenciales guardadas en ${name}. Guardá esta contraseña en tu gestor: no se vuelve a mostrar.\n`);
  console.log(`  Email:      ${email}`);
  console.log(`  Contraseña: ${password}\n`);
  console.log(operation
    ? 'Para iniciar la operación local: npm run admin:operacion  y abrí http://127.0.0.1:4323/login'
    : 'Para iniciar: npm run admin:dev  y abrí http://127.0.0.1:4322/login');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
