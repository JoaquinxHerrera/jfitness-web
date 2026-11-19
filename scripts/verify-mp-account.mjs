// Comprueba que MP_COLLECTOR_ID es la cuenta del access token de Mercado Pago, con GET /users/me
// (solo lectura). Nunca imprime el token ni los números de cuenta: solo si coinciden.
// Obligatorio con las credenciales de producción antes de publicar (MVP, etapa G).
//
// Uso: node scripts/verify-mp-account.mjs [--vars-file=ruta]
//   Lee MP_ACCESS_TOKEN y MP_COLLECTOR_ID del entorno o, si no están, del archivo (por omisión
//   .dev.vars). Sale con 0 solo si coinciden.
//   El archivo lo lee el script: de él solo toma esas dos líneas, sin procesar las demás y sin
//   cargar nada en process.env. No se usa --env-file porque choca con la opción de Node del mismo
//   nombre: Node 24 la revisa aunque vaya después del nombre del script, y con un archivo inexistente
//   corta con su propio error (código 9). Puesta después del script no carga las variables
//   (comprobado el 19/11/2026); puesta antes, sí.
import { existsSync, readFileSync } from 'node:fs';
import { getAccountId, mercadoPagoConfig } from '../src/lib/mercadopago.ts';

const KEYS = ['MP_ACCESS_TOKEN', 'MP_COLLECTOR_ID'];
// Solo las líneas de esas dos variables; el resto del archivo no se procesa
const LINE = /^\s*(MP_ACCESS_TOKEN|MP_COLLECTOR_ID)\s*=\s*(.*)$/;
const given = process.argv.find((item) => item.startsWith('--vars-file='))?.slice('--vars-file='.length);
const file = given ?? '.dev.vars';

function fromFile(path) {
  const values = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = line.match(LINE);
    if (match) values[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return values;
}

// Un archivo indicado que no existe es un error; sin --vars-file, la falta de .dev.vars deja solo el entorno
const problem = process.argv.some((item) => item.startsWith('--env-file'))
  ? 'no se usa --env-file (choca con la opción de Node del mismo nombre): usá --vars-file=ruta'
  : given !== undefined && !existsSync(file) ? `no existe el archivo indicado en --vars-file (${file})` : null;
const stored = problem || !existsSync(file) ? {} : fromFile(file);
const env = Object.fromEntries(KEYS.map((key) => [key, process.env[key] ?? stored[key]]));
const token = env.MP_ACCESS_TOKEN?.trim();
const say = (line) => console.log(token ? line.split(token).join('[TOKEN]') : line);

// El código de salida se fija con process.exitCode y no con process.exit(): cortar el proceso con la
// conexión de fetch todavía abierta hace fallar a Node en Windows (código 127) aunque las cuentas
// coincidan. Así Node termina solo cuando se cierra la conexión
if (problem) {
  say(`Resultado: NO VERIFICADO (${problem})`);
  process.exitCode = 1;
} else {
  say(`MP_ACCESS_TOKEN: ${token ? 'presente' : 'falta'}`);
  say(`MP_COLLECTOR_ID: ${!env.MP_COLLECTOR_ID ? 'falta' : /^\d{1,20}$/.test(env.MP_COLLECTOR_ID.trim()) ? 'presente' : 'formato inválido (solo dígitos)'}`);
  const config = mercadoPagoConfig(env);
  if (!config) {
    say('Resultado: NO VERIFICADO (faltan datos)');
    process.exitCode = 1;
  } else {
    try {
      const account = await getAccountId(config);
      const ok = account === config.collectorId;
      say(`Cuenta del token (GET /users/me) y MP_COLLECTOR_ID: ${ok ? 'coinciden' : 'NO COINCIDEN'}`);
      process.exitCode = ok ? 0 : 1;
    } catch (error) {
      say(`Resultado: NO VERIFICADO (Mercado Pago: ${error instanceof Error ? error.message : 'error'})`);
      process.exitCode = 1;
    }
  }
}
