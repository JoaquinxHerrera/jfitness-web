// Cloudflare Access en producción (MVP, etapa E1). Access autentica antes de que el pedido llegue al
// Worker y le agrega su token (JWT) en el encabezado Cf-Access-Jwt-Assertion. El panel NO confía en que
// Access esté delante: valida el token completo en cada pedido y, ante cualquier falla, deniega.
//
// Validación (docs de Cloudflare "Validate JWTs" y "Application token", consultadas el 26/11/2026):
// - firma RS256 con la clave pública del equipo que indica el kid, tomada de
//   <equipo>/cdn-cgi/access/certs (JWKS); las claves rotan cada 6 semanas, así que no se fijan en el código;
// - iss exactamente igual al dominio del equipo; aud contiene el AUD de la aplicación;
// - exp en el futuro; nbf e iat, si vienen, no en el futuro; type = "app";
// - email presente y en la lista de emails permitidos (ADMIN_ACCESS_EMAILS).
// Nunca se registra ni se devuelve el token: solo el motivo del rechazo, sin datos.
import type { Env } from './types.ts';

export const ACCESS_HEADER = 'cf-access-jwt-assertion';
const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
// Solo las pruebas cambian la dirección de las claves, y solo hacia un servidor local
const LOCAL_CERTS = /^http:\/\/127\.0\.0\.1:\d{2,5}\/[A-Za-z0-9/._-]*$/;
const AUDIENCE = /^[A-Za-z0-9]{16,128}$/;
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
const MAX_TOKEN = 8192;
const CERTS_TIMEOUT_MS = 5_000;
// Claves guardadas en memoria del Worker: una hora; ante un kid desconocido se vuelven a pedir, como
// mucho una vez por minuto
const CERTS_TTL_MS = 60 * 60_000;
const REFETCH_MS = 60_000;

export interface AccessConfig {
  teamDomain: string;
  audience: string;
  emails: Set<string>;
  host: string;
  certsUrl: string;
}

// null si falta algo o tiene otra forma: sin configuración completa el panel no responde nada
export function accessConfig(env: Env): AccessConfig | null {
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim() ?? '';
  const audience = env.ACCESS_AUD?.trim() ?? '';
  const host = env.ADMIN_HOST?.trim().toLowerCase() ?? '';
  const emails = (env.ADMIN_ACCESS_EMAILS ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (env.AUTH_MODE !== 'access' || !TEAM_DOMAIN.test(teamDomain) || !AUDIENCE.test(audience) || !host || !/^[a-z0-9.-]+$/.test(host)) return null;
  if (!emails.length || !emails.every((email) => EMAIL.test(email)) || !env.SESSION_SECRET) return null;
  const certsUrl = env.ACCESS_CERTS_URL && LOCAL_CERTS.test(env.ACCESS_CERTS_URL) ? env.ACCESS_CERTS_URL : `${teamDomain}/cdn-cgi/access/certs`;
  return { teamDomain, audience, emails: new Set(emails), host, certsUrl };
}

const decoder = new TextDecoder();
function fromBase64url(text: string) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('base64url inválido');
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
const parsePart = (text: string) => JSON.parse(decoder.decode(fromBase64url(text)));

interface Jwk { kid?: unknown; kty?: unknown; n?: unknown; e?: unknown; alg?: unknown; use?: unknown }
const cache = new Map<string, { keys: Map<string, CryptoKey>; fetchedAt: number; lastAttempt: number }>();

// Solo para las pruebas: cada prueba empieza sin claves en memoria
export const clearAccessKeys = () => cache.clear();

async function loadKeys(url: string, fetcher: typeof fetch) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(CERTS_TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`claves: respondió ${response.status}`);
  const data: any = await response.json();
  if (!Array.isArray(data?.keys)) throw new Error('claves: sin lista');
  const keys = new Map<string, CryptoKey>();
  for (const jwk of data.keys as Jwk[]) {
    // Solo claves RSA de firma RS256, con kid
    if (typeof jwk?.kid !== 'string' || jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue;
    if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue;
    if (jwk.use !== undefined && jwk.use !== 'sig') continue;
    try {
      keys.set(jwk.kid, await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    } catch { /* una clave mal formada se ignora */ }
  }
  return keys;
}

async function keyFor(config: AccessConfig, kid: string, now: number, fetcher: typeof fetch) {
  let entry = cache.get(config.certsUrl);
  const stale = !entry || now - entry.fetchedAt > CERTS_TTL_MS;
  const unknown = entry && !entry.keys.has(kid) && now - entry.lastAttempt > REFETCH_MS;
  if (stale || unknown) {
    // El intento se anota antes de pedir: si falla, igual se espera el minuto para el siguiente
    if (entry) entry.lastAttempt = now;
    const keys = await loadKeys(config.certsUrl, fetcher);
    entry = { keys, fetchedAt: now, lastAttempt: now };
    cache.set(config.certsUrl, entry);
  }
  return entry!.keys.get(kid) ?? null;
}

export type AccessResult = { ok: true; email: string } | { ok: false; reason: string };

// Valida el token del pedido. Nunca lanza: cualquier error es un rechazo
export async function verifyAccess(request: Request, config: AccessConfig, options: { now?: number; fetch?: typeof fetch } = {}): Promise<AccessResult> {
  const now = options.now ?? Date.now();
  const deny = (reason: string): AccessResult => ({ ok: false, reason });
  try {
    const url = new URL(request.url);
    const hostHeader = (request.headers.get('host') ?? '').split(':')[0].toLowerCase();
    // Solo por la dirección del panel: nunca por workers.dev ni por otra ruta que no pase por Access
    if (url.hostname.toLowerCase() !== config.host || hostHeader !== config.host) return deny('dirección');
    const token = request.headers.get(ACCESS_HEADER) ?? '';
    if (!token || token.length > MAX_TOKEN) return deny('sin token');
    const parts = token.split('.');
    if (parts.length !== 3) return deny('forma');
    const header = parsePart(parts[0]);
    const claims = parsePart(parts[1]);
    if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid) return deny('algoritmo');
    const key = await keyFor(config, header.kid, now, options.fetch ?? fetch);
    if (!key) return deny('clave desconocida');
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64url(parts[2]), signed))) return deny('firma');
    const seconds = now / 1000;
    if (claims?.iss !== config.teamDomain) return deny('emisor');
    const audience = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    if (!audience.includes(config.audience)) return deny('audiencia');
    if (typeof claims?.exp !== 'number' || claims.exp <= seconds) return deny('vencido');
    if (claims?.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > seconds)) return deny('todavía no vale');
    if (claims?.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat > seconds)) return deny('emitido en el futuro');
    if (claims?.type !== 'app') return deny('tipo');
    const email = typeof claims?.email === 'string' ? claims.email.trim().toLowerCase() : '';
    if (!email || !config.emails.has(email)) return deny('email no permitido');
    return { ok: true, email };
  } catch {
    return deny('token inválido');
  }
}
