// Canje del enlace del email (MVP, etapa C): /descargas manda la credencial del fragmento por POST y,
// si vale, queda en la cookie. Responde sin cuerpo y nunca devuelve ni registra la credencial.
// Orden: tipo de contenido y origen (no consumen intentos) → secreto e IP → reservar un intento →
// recién entonces leer y validar la credencial (un cuerpo mal formado consume el intento).
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { accessIpHash, claimAccessAttempt, clientIp, CREDENTIAL, privateHeaders, rememberOrder, validCredentials, validSecret } from '../../lib/access';

export const prerender = false;
const MAX_BODY = 512;
const DRAIN_LIMIT = 4096;
const DRAIN_MS = 1000;
const BODY_MS = 2000;

// Lee el cuerpo sin creer en Content-Length: acumula a lo sumo MAX_BODY bytes y devuelve null si se
// pasa, si no termina antes de BODY_MS o si se corta. En todos los casos la lectura se cancela al salir
async function readBody(request: Request): Promise<string | null> {
  const body = request.body;
  if (!body) return '';
  if (body.locked || Number(request.headers.get('content-length') ?? 0) > MAX_BODY) {
    if (!body.locked) await body.cancel().catch(() => null);
    return null;
  }
  const reader = body.getReader();
  const kept = new Uint8Array(MAX_BODY);
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'tope'>((resolve) => { timer = setTimeout(() => resolve('tope'), BODY_MS); });
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk === 'tope') return null;
      if (chunk.done) break;
      if (size + chunk.value.byteLength > MAX_BODY) return null;
      kept.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => null);
  }
  return new TextDecoder().decode(kept.subarray(0, size));
}

async function drain(request: Request) {
  const body = request.body;
  if (!body || body.locked) return;
  const declared = request.headers.get('content-length') ?? '';
  if (!/^\d{1,4}$/.test(declared) || Number(declared) > DRAIN_LIMIT) {
    await body.cancel().catch(() => null);
    return;
  }
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'tope'>((resolve) => { timer = setTimeout(() => resolve('tope'), DRAIN_MS); });
  try {
    for (let read = 0; read <= DRAIN_LIMIT;) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk === 'tope' || chunk.done) break;
      read += chunk.value.byteLength;
    }
  } catch {
    // Un cuerpo cortado no cambia el rechazo
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => null);
  }
}

export const POST: APIRoute = async ({ request, cookies }) => {
  const headers = new Headers();
  privateHeaders(headers);
  const reply = (status: number) => new Response(null, { status, headers });
  // Un rechazo antes de leer la credencial descarta el cuerpo si es chico: responder sin leerlo hace
  // que algunos servidores corten la conexión mientras el cliente todavía lo envía. Solo se lee con un
  // Content-Length declarado de hasta DRAIN_LIMIT, nunca más de DRAIN_LIMIT bytes y con un tope de
  // DRAIN_MS; sin largo declarado, con uno mayor o al vencer el tope, el cuerpo se cancela sin leer
  const reject = async (status: number) => {
    await drain(request);
    return reply(status);
  };
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('content-type') ?? '')) return reject(415);
  // Un formulario de otro sitio no puede mandar JSON sin una consulta previa de CORS, que no se habilita
  if (request.headers.get('origin') !== new URL(request.url).origin) return reject(403);
  const secret = env.ACCESS_TOKEN_SECRET;
  if (!validSecret(secret)) return reject(503);
  const ip = clientIp(request);
  if (!ip) return reject(400);
  try {
    if (!(await claimAccessAttempt(env.DB, await accessIpHash(ip, secret)))) return reject(429);
  } catch {
    return reject(503);
  }
  const text = await readBody(request);
  let credential: unknown = null;
  try { credential = text === null ? null : JSON.parse(text)?.credencial; } catch { credential = null; }
  if (typeof credential !== 'string' || !CREDENTIAL.test(credential)) return reply(400);
  // Misma respuesta para una firma inválida, de otra versión o de un pedido inexistente
  const [valid] = await validCredentials(env.DB, secret, [credential]);
  if (!valid) return reply(400);
  await rememberOrder(env.DB, secret, cookies, valid.slice(0, 32));
  return reply(204);
};

export const ALL: APIRoute = () => new Response(null, { status: 404 });
