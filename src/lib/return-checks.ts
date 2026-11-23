// Límite de las consultas a Mercado Pago que puede provocar el retorno (MVP, etapa A). Cualquiera
// puede abrir /compra/exito con números inventados; sin límite, cada visita gastaría una consulta con
// el token de la tienda. Antes de consultar, una sola sentencia de D1 (atómica) reserva el turno solo si:
// - la referencia de la dirección es un pedido existente (los números de pedido no se pueden adivinar);
// - ese pedido no se consultó en los últimos 10 segundos;
// - esa IP hizo menos de 10 consultas en el último minuto (protección secundaria: la IP depende de
//   un encabezado de Cloudflare cuya resistencia a falsificaciones se verifica en la etapa F);
// - la tienda hizo menos de 60 consultas desde el retorno en el último minuto (protección principal,
//   no depende de la IP).
// Sin turno no se consulta y la página muestra el mensaje neutro: nunca un estado guardado.
//
// La IP nunca se guarda ni se registra: solo un HMAC-SHA256 con una clave derivada del access token
// (HMAC(token, "jf-retorno-ip:v1")). Sin el token, el hash no se puede revertir probando todas las
// IPv4. Cambiar el token solo reinicia los contadores. Las IPv6 se agrupan por su prefijo /64, que
// suele ser de una sola conexión. Las filas se borran a las 24 horas, en el mismo batch.

export const RETURN_LIMITS = { orderSeconds: 10, perIpPerMinute: 10, globalPerMinute: 60, keepHours: 24 };

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const encoder = new TextEncoder();
const hmac = async (key: ArrayBuffer | Uint8Array, text: string) => {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', imported, encoder.encode(text));
};

// IPv4 tal cual; IPv6 reducida a su prefijo /64 ("2001:db8:1:2::/64"); una IPv4 escrita como IPv6
// (::ffff:1.2.3.4) cuenta como IPv4. Lo que no tenga forma de IP queda como texto, en minúsculas
export function normalizeIp(value: string) {
  const ip = value.trim().toLowerCase();
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  if (!ip.includes(':') || !/^[0-9a-f:.]+$/.test(ip)) return ip;
  const halves = ip.split('::');
  if (halves.length > 2) return ip;
  const groups = (part: string) => (part ? part.split(':') : []);
  const [head, tail] = [groups(halves[0]), groups(halves[1] ?? '')];
  // Una IPv4 al final (por ejemplo 64:ff9b::1.2.3.4) ocupa los dos últimos grupos
  const last = (tail.length ? tail : head).at(-1) ?? '';
  const width = last.includes('.') ? 7 : 8;
  const missing = halves.length === 2 ? width - head.length - tail.length : 0;
  if (missing < 0 || (halves.length === 1 && head.length !== width)) return ip;
  const full = [...head, ...Array(missing).fill('0'), ...tail];
  if (full.slice(0, 4).some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return ip;
  return `${full.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// HMAC de la IP normalizada con una clave derivada del secreto: clave = HMAC(secreto, etiqueta). Cada
// uso tiene su etiqueta, así sus hashes no se mezclan entre sí ni con otros usos del secreto.
// Ni la IP, ni el secreto, ni la clave derivada salen de esta función
export async function hmacIp(ip: string, secret: string, label: string) {
  const key = await hmac(encoder.encode(secret), label);
  return hex(await hmac(key, normalizeIp(ip)));
}

// Retorno (etapa A): clave derivada del access token de Mercado Pago
export const hashIp = (ip: string, token: string) => hmacIp(ip, token, 'jf-retorno-ip:v1');

const before = (now: number, seconds: number) => new Date(now - seconds * 1000).toISOString();

// true si esta visita puede consultar a Mercado Pago
export async function claimReturnCheck(db: D1Database, orderId: string, ipHash: string, now = Date.now(), limits = RETURN_LIMITS) {
  const [, inserted] = await db.batch([
    db.prepare('DELETE FROM return_checks WHERE checked_at < ?').bind(before(now, limits.keepHours * 3600)),
    db.prepare(`INSERT INTO return_checks (order_id, ip_hash, checked_at)
      SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM orders WHERE id = ?1)
        AND NOT EXISTS (SELECT 1 FROM return_checks WHERE order_id = ?1 AND checked_at > ?4)
        AND (SELECT count(*) FROM return_checks WHERE ip_hash = ?2 AND checked_at > ?5) < ?6
        AND (SELECT count(*) FROM return_checks WHERE checked_at > ?5) < ?7`)
      .bind(orderId, ipHash, new Date(now).toISOString(), before(now, limits.orderSeconds), before(now, 60), limits.perIpPerMinute, limits.globalPerMinute),
  ]);
  return inserted.meta.changes === 1;
}
