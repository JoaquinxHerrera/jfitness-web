// Cierre privado de la tienda (etapa G, momento 3). Lo llama src/middleware.ts antes de leer D1.
//
// Fuera de 127.0.0.1 o localhost, la tienda está cerrada salvo que se cumpla una de estas condiciones:
// - TIENDA_PUBLICA vale exactamente 'si' (el lanzamiento: abrirla es una decisión explícita);
// - el pedido trae la cookie jf_privado con el valor exacto de TIENDA_PRIVADA_CLAVE (secreto del
//   servidor, al menos 32 caracteres). Sin el secreto, o con uno más corto, no entra nadie;
// - es el aviso de Mercado Pago o de PayPal: solo POST a /api/mp/aviso o /api/paypal/aviso, exacto. Esas
//   rutas siguen exigiendo su firma (responden 401 sin ella), así que la excepción no abre nada más.
// En local (wrangler dev, astro dev y las pruebas) no aplica: la dirección es 127.0.0.1 o localhost.
// No cubre los archivos estáticos públicos (imágenes, CSS, JS, favicon): se sirven sin pasar por el Worker.
export const PRIVATE_COOKIE = 'jf_privado';
export const MIN_PRIVATE_KEY = 32;
const WEBHOOK_PATHS = new Set(['/api/mp/aviso', '/api/paypal/aviso']);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface PrivateStoreEnv {
  TIENDA_PRIVADA_CLAVE?: string;
  TIENDA_PUBLICA?: string;
}

function readCookie(header: string | null, name: string) {
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

// Compara en tiempo constante: los dos textos se reducen a SHA-256 y se comparan todos los bytes
async function sameSecret(a: string, b: string) {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([a, b].map(async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))));
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index];
  return diff === 0;
}

const closed = () =>
  new Response('No encontrado', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
  });

// null si el pedido puede seguir; si no, la respuesta de la tienda cerrada
export async function privateStoreResponse(request: Request, env: PrivateStoreEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (LOCAL_HOSTS.has(url.hostname)) return null;
  if (env.TIENDA_PUBLICA === 'si') return null;
  if (request.method === 'POST' && WEBHOOK_PATHS.has(url.pathname)) return null;
  const key = env.TIENDA_PRIVADA_CLAVE ?? '';
  if (key.length >= MIN_PRIVATE_KEY) {
    const cookie = readCookie(request.headers.get('cookie'), PRIVATE_COOKIE);
    if (cookie !== null && (await sameSecret(cookie, key))) return null;
  }
  return closed();
}
