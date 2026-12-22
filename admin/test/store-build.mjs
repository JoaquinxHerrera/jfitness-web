// Credenciales fuera de las carpetas de prueba. Al compilar la tienda, el plugin de Cloudflare copia
// el .dev.vars del proyecto (con el token de Mercado Pago) a <salida>/server/.dev.vars. Las pruebas
// no lo usan (Wrangler arranca con --env-file y así no lee .dev.vars), pero la copia no debe quedar
// en carpetas temporales: se borra apenas termina la compilación, aunque falle, y se comprueba que no
// quedó ninguna. La herramienta de roturas usa el mismo criterio para no copiarlas.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Archivos de credenciales locales: .dev.vars, .dev.vars.<entorno>, .env y variantes
export const isSecretFile = (file) => /^\.(dev\.vars|env)(\.|$)/i.test(path.basename(file));

// Rutas de archivos de credenciales dentro de una carpeta, sin entrar a node_modules
export function findSecrets(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full);
      } else if (isSecretFile(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(dir);
  return found;
}

// Borra las credenciales de una carpeta y falla si alguna no se pudo borrar. Devuelve cuántas borró
export function removeSecrets(dir) {
  const found = findSecrets(dir);
  for (const file of found) rmSync(file, { force: true });
  const left = findSecrets(dir);
  if (left.length) throw new Error(`Quedaron credenciales en la carpeta de prueba: ${left.map((file) => path.relative(dir, file)).join(', ')}`);
  return found.length;
}

// Compila la tienda en outDir y quita la copia de .dev.vars, aunque la compilación falle.
// La compilación también reescribe .wrangler/deploy/config.json del proyecto, que indica qué compilación
// usa "wrangler deploy": se deja como estaba, para que nunca apunte a una carpeta de pruebas
// promoDate: fecha que la tienda compilada usa para la promo, para que las pruebas no dependan del día.
// Por omisión el 27/12/2026, ya sin promo: los precios son los de la base
export const AFTER_PROMO = '2026-12-27T12:00:00-03:00';
export const DURING_PROMO = '2026-12-01T12:00:00-03:00';
export function buildStore(root, outDir, tempDir, { promoDate = AFTER_PROMO } = {}) {
  const pointer = path.join(root, '.wrangler', 'deploy', 'config.json');
  const previous = existsSync(pointer) ? readFileSync(pointer) : null;
  try {
    execFileSync(process.execPath, [path.join(root, 'node_modules', 'astro', 'bin', 'astro.mjs'), 'build', '--outDir', outDir], {
      cwd: root, stdio: 'pipe', timeout: 120_000, killSignal: 'SIGKILL', env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', JF_PROMO_FECHA: promoDate, TEMP: tempDir, TMP: tempDir },
    });
  } finally {
    if (previous) writeFileSync(pointer, previous);
    else rmSync(pointer, { force: true });
    removeSecrets(outDir);
  }
}
