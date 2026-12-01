// Operación local del panel contra D1 y KV de producción (etapa G). Ver admin/wrangler.operacion.jsonc.
// Wrangler resuelve las rutas relativas de --env-file desde la carpeta de la configuración (admin/), así
// que acá se pasa la ruta absoluta. Con --env-file, Wrangler no lee admin/.dev.vars. Este script no lee
// el archivo de credenciales: solo comprueba que exista.
// Uso: npm run admin:operacion
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OPERATION_CONFIG = path.join(root, 'admin', 'wrangler.operacion.jsonc');
export const OPERATION_ENV_FILE = path.join(root, 'admin', '.dev.vars.operacion');
export const operationArgs = () => [
  'dev', '--config', OPERATION_CONFIG, '--ip', '127.0.0.1', '--port', '4323',
  '--env-file', OPERATION_ENV_FILE, '--no-show-interactive-dev-session',
];

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!existsSync(OPERATION_ENV_FILE)) {
    console.error('Falta admin/.dev.vars.operacion (LOCAL_DEV_MARKER, ADMIN_EMAIL, ADMIN_PASSWORD_HASH, ADMIN_PASSWORD_SALT y SESSION_SECRET).');
    process.exit(1);
  }
  const child = spawn(process.execPath, [path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), ...operationArgs()], { cwd: root, stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 1));
}
