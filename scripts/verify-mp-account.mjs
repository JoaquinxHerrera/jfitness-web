// Comprueba que MP_COLLECTOR_ID es la cuenta del access token de Mercado Pago, con GET /users/me
// (solo lectura). Nunca imprime el token ni los números de cuenta: solo si coinciden.
// Obligatorio con las credenciales de producción antes de publicar (MVP, etapa G).
//
// Uso: node scripts/verify-mp-account.mjs [--env-file=ruta]
//   Lee MP_ACCESS_TOKEN y MP_COLLECTOR_ID del entorno o, si no están, del archivo (por omisión
//   .dev.vars). Del archivo solo usa esas dos líneas. Sale con 0 solo si coinciden.
import { existsSync, readFileSync } from 'node:fs';
import { getAccountId, mercadoPagoConfig } from '../src/lib/mercadopago.ts';

const KEYS = ['MP_ACCESS_TOKEN', 'MP_COLLECTOR_ID'];
const file = process.argv.find((item) => item.startsWith('--env-file='))?.slice(11) ?? '.dev.vars';

function fromFile(path) {
  if (!existsSync(path)) return {};
  const values = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)$/);
    if (match && KEYS.includes(match[1])) values[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return values;
}

const stored = fromFile(file);
const env = Object.fromEntries(KEYS.map((key) => [key, process.env[key] ?? stored[key]]));
const token = env.MP_ACCESS_TOKEN?.trim();
const say = (line) => console.log(token ? line.split(token).join('[TOKEN]') : line);

say(`MP_ACCESS_TOKEN: ${token ? 'presente' : 'falta'}`);
say(`MP_COLLECTOR_ID: ${!env.MP_COLLECTOR_ID ? 'falta' : /^\d{1,20}$/.test(env.MP_COLLECTOR_ID.trim()) ? 'presente' : 'formato inválido (solo dígitos)'}`);
const config = mercadoPagoConfig(env);
if (!config) {
  say('Resultado: NO VERIFICADO (faltan datos)');
  process.exit(1);
}
try {
  const account = await getAccountId(config);
  const ok = account === config.collectorId;
  say(`Cuenta del token (GET /users/me) y MP_COLLECTOR_ID: ${ok ? 'coinciden' : 'NO COINCIDEN'}`);
  process.exit(ok ? 0 : 1);
} catch (error) {
  say(`Resultado: NO VERIFICADO (Mercado Pago: ${error instanceof Error ? error.message : 'error'})`);
  process.exit(1);
}
