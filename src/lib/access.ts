// Acceso a las compras (MVP, etapa C, sección 6).
//
// Credencial de un pedido: "<pedido>.<firma>", con firma = base64url(HMAC-SHA256(ACCESS_TOKEN_SECRET,
// "jf-acceso:v1:<pedido>:<access_version>")), completa (32 bytes, 43 caracteres). No se guarda: se
// recalcula para verificar. Incrementar access_version la invalida; cambiar el secreto invalida todas.
//
// Cookie __Host-jf_compras: un llavero de hasta 10 credenciales, que no da acceso por sí misma. En cada
// lectura se recalcula cada firma con la versión actual de la base. El acceso a un archivo lo decide
// la base en cada descarga (downloads.ts). La recuperación de compras anteriores (/mis-compras, con
// todos los pedidos pagados de un email) es de la etapa D: el límite de 10 no hace perder el acceso.
//
// Nunca se registran ni se muestran credenciales: no van en el HTML, en las direcciones de descarga
// ni en los registros.
import { hmacIp } from './return-checks.ts';

export const COOKIE_NAME = '__Host-jf_compras';
export const MAX_CREDENTIALS = 10;
const COOKIE_DAYS = 180;
const MAX_COOKIE_LENGTH = 1024; // 10 credenciales de 76 caracteres y sus separadores, con margen
const MIN_SECRET_BYTES = 32;
const SIGNATURE_BYTES = 32;
export const CREDENTIAL = /^([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;
const ORDER_ID = /^[0-9a-f]{32}$/;

const encoder = new TextEncoder();

export const validSecret = (secret: string | undefined): secret is string => !!secret && encoder.encode(secret).length >= MIN_SECRET_BYTES;

async function hmac(secret: string, message: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

const toBase64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function fromBase64url(text: string) {
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return new Uint8Array(0);
  }
}

// Comparación de tiempo constante: recorre siempre todos los bytes y acumula las diferencias con XOR
// y OR, sin salir antes. Los largos se validan antes (no son secretos: siempre 32 bytes)
export function constantTimeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];
  return diff === 0;
}

const signature = (secret: string, orderId: string, version: number) => hmac(secret, `jf-acceso:v1:${orderId}:${version}`);

export async function signCredential(secret: string, orderId: string, version: number) {
  if (!validSecret(secret) || !ORDER_ID.test(orderId)) throw new Error('credencial imposible de firmar');
  return `${orderId}.${toBase64url(await signature(secret, orderId, version))}`;
}

// true solo si la forma es exacta y la firma coincide con la de esa versión del pedido
export async function verifyCredential(secret: string | undefined, credential: string, version: number) {
  if (!validSecret(secret)) return false;
  const match = CREDENTIAL.exec(credential);
  if (!match) return false;
  const received = fromBase64url(match[2]);
  // Solo la forma canónica: 43 caracteres tienen 2 bits de relleno al final, y dos textos distintos
  // podrían decodificar a los mismos bytes. (Se compara el texto recibido consigo mismo, no un secreto)
  if (received.length !== SIGNATURE_BYTES || toBase64url(received) !== match[2]) return false;
  return constantTimeEqual(received, await signature(secret, match[1], version));
}

// Enlace del email de acceso (etapa D): la credencial va en el fragmento, que nunca llega al servidor
export const accessLink = (siteUrl: string, credential: string) => `${siteUrl}/descargas#${credential}`;

// Revocar: las credenciales anteriores del pedido dejan de valer (el botón del panel es de la etapa E)
export const revokeAccess = (db: D1Database, orderId: string) =>
  db.prepare('UPDATE orders SET access_version = access_version + 1 WHERE id = ?').bind(orderId).run();

// Entradas de la cookie con forma válida, sin repetir y en orden
export function readCookie(value: string | undefined) {
  if (!value || value.length > MAX_COOKIE_LENGTH) return [];
  const seen = new Set<string>();
  const entries: string[] = [];
  // Repetidas: por la entrada completa (de un pedido solo puede valer una firma, la de su versión actual)
  for (const item of value.split(',')) {
    if (!CREDENTIAL.test(item) || seen.has(item)) continue;
    seen.add(item);
    entries.push(item);
    if (entries.length === MAX_CREDENTIALS) break;
  }
  return entries;
}

// Las credenciales de la cookie que siguen valiendo: pedido existente y firma de su versión actual
export async function validCredentials(db: D1Database, secret: string | undefined, entries: string[]) {
  if (!validSecret(secret) || !entries.length) return [];
  const ids = entries.map((entry) => entry.slice(0, 32));
  const { results } = await db.prepare(`SELECT id, access_version FROM orders WHERE id IN (${ids.map(() => '?').join(', ')})`)
    .bind(...ids).all<{ id: string; access_version: number }>();
  const versions = new Map(results.map((row) => [row.id, Number(row.access_version)]));
  const valid: string[] = [];
  for (const entry of entries) {
    const version = versions.get(entry.slice(0, 32));
    if (version !== undefined && await verifyCredential(secret, entry, version)) valid.push(entry);
  }
  return valid;
}

// Agrega una credencial a las válidas: reemplaza la del mismo pedido y, con la cookie llena, sale la
// más vieja. La nueva queda al final y nunca se descarta. (Las inválidas ya salieron al validar)
export function addCredential(valid: string[], fresh: string) {
  const list = [...valid.filter((entry) => entry.slice(0, 32) !== fresh.slice(0, 32)), fresh];
  return list.slice(Math.max(0, list.length - MAX_CREDENTIALS));
}

export interface CookieJar {
  set(name: string, value: string, options: Record<string, unknown>): void;
  delete(name: string, options: Record<string, unknown>): void;
}

// Atributos del prefijo __Host-: Secure, Path=/ y sin Domain. Lax: tiene que llegar al volver de
// Mercado Pago y al abrir el enlace desde el email
export function writeCookie(cookies: CookieJar, entries: string[]) {
  if (!entries.length) {
    cookies.delete(COOKIE_NAME, { path: '/', secure: true, httpOnly: true, sameSite: 'lax' });
    return;
  }
  cookies.set(COOKIE_NAME, entries.join(','), {
    path: '/', secure: true, httpOnly: true, sameSite: 'lax', maxAge: COOKIE_DAYS * 86_400, encode: (text: string) => text,
  });
}

// Agrega a la cookie la credencial actual de un pedido existente ("Ir a pagar" y el canje del enlace).
// Sin un secreto válido no hace nada: el pago nunca depende del acceso
export async function rememberOrder(db: D1Database, secret: string | undefined, cookies: CookieJar & { get(name: string): { value: string } | undefined }, orderId: string) {
  if (!validSecret(secret) || !ORDER_ID.test(orderId)) return false;
  const version = await db.prepare('SELECT access_version FROM orders WHERE id = ?').bind(orderId).first<number>('access_version');
  if (version === null) return false;
  const current = await validCredentials(db, secret, readCookie(cookies.get(COOKIE_NAME)?.value));
  writeCookie(cookies, addCredential(current, await signCredential(secret, orderId, Number(version))));
  return true;
}

// Límite del canje (POST /api/acceso): 20 intentos por IP cada 10 minutos, contando válidos e inválidos.
// Una sola sentencia cuenta e inserta, y el batch borra antes lo de más de 24 horas: dos pedidos a la vez
// no pueden pasar el límite, porque D1 ejecuta las escrituras de una base en serie
export const ACCESS_LIMITS = { perIp: 20, windowMinutes: 10, keepHours: 24 };

export const accessIpHash = (ip: string, secret: string) => hmacIp(ip, secret, 'jf-acceso-ip:v1');

export async function claimAccessAttempt(db: D1Database, ipHash: string, now = Date.now(), limits = ACCESS_LIMITS) {
  const iso = (time: number) => new Date(time).toISOString();
  const [, inserted] = await db.batch([
    db.prepare('DELETE FROM access_attempts WHERE attempted_at < ?1').bind(iso(now - limits.keepHours * 3_600_000)),
    db.prepare(`INSERT INTO access_attempts (ip_hash, attempted_at)
      SELECT ?1, ?2 WHERE (SELECT count(*) FROM access_attempts WHERE ip_hash = ?1 AND attempted_at > ?3) < ?4`)
      .bind(ipHash, iso(now), iso(now - limits.windowMinutes * 60_000), limits.perIp),
  ]);
  return inserted.meta.changes === 1;
}

// IP del visitante: solo CF-Connecting-IP, que pone Cloudflare (nunca X-Forwarded-For ni X-Real-IP).
// Sin ese encabezado: en local (127.0.0.1 o localhost, sin Cloudflare) se usa "desconocida"; en
// cualquier otro caso, null y la petición se rechaza
export function clientIp(request: Request) {
  const header = request.headers.get('cf-connecting-ip')?.trim();
  if (header) return header;
  const host = new URL(request.url).hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' ? 'desconocida' : null;
}

// Encabezados de todo lo privado: sin caché, sin referer, sin indexar
export function privateHeaders(headers: Headers) {
  headers.set('cache-control', 'no-store');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('x-robots-tag', 'noindex');
  headers.set('x-content-type-options', 'nosniff');
}
