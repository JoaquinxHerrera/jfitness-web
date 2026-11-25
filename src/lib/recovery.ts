// Recuperación de compras: /mis-compras (MVP, etapa D2.3, secciones 6 y 7).
//
// Quien ingresa un email recibe, SOLO en ese email, un mensaje con los enlaces de descarga de sus pedidos
// con derecho a descargar: hasta 20, del más reciente al más antiguo, firmados con la access_version
// actual de cada uno. Son los mismos enlaces de la etapa C (/descargas#<credencial>, canjeados por
// /api/acceso). No hay fecha de corte: la recuperación sirve también para los pedidos anteriores.
//
// - La página responde siempre lo mismo, exista o no el email; todo lo de acá corre después de
//   responder (waitUntil) y nunca lanza.
// - Dos capas de límites, cada una en una sola sentencia atómica:
//   1. solicitudes admitidas (recovery_requests): 3 por hora y 5 cada 24 horas por email, 10 por hora
//      por IP y 60 por hora en total;
//   2. envíos de recuperación creados (email_log): 20 cada 24 horas y 5 por hora, y solo si en las
//      últimas 24 horas se crearon o intentaron menos de 80 envíos de cualquier tipo (los emails de
//      acceso tienen prioridad y nunca se bloquean). Sin cupo queda un registro 'omitido'.
// - Una solicitud sin pedidos con derecho a descargar no crea ningún envío.
// - Sin reintentos automáticos: si el intento falla, quien la pidió puede volver a pedirla. Una
//   recuperación trabada en 'enviando' la cierra el Cron como incierta (email-queue.ts).
// - Nunca se guarda el email en claro: solo su HMAC (email_hash); la dirección vive en memoria hasta
//   el intento. Tampoco la IP: solo su HMAC.
import { ENTITLED } from './downloads.ts';
import { attemptSend, type AttemptResult, type EmailConfig } from './email.ts';
import { hmacIp } from './return-checks.ts';

export const RECOVERY_LIMITS = { perEmailHour: 3, perEmailDay: 5, perIpHour: 10, globalHour: 60, keepHours: 48 };
export const RECOVERY_SEND_LIMITS = { perDay: 20, perHour: 5, totalDay: 80 };
export const MAX_RECOVERY_ORDERS = 20;

// Misma validación que el email del pedido (orders.ts): así se encuentran los pedidos guardados
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL = 254;
export function normalizeRecoveryEmail(value: string) {
  const email = value.trim().toLowerCase();
  return email.length <= MAX_EMAIL && EMAIL.test(email) ? email : null;
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const hmac = async (key: Uint8Array | ArrayBuffer, text: string) => {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', imported, encoder.encode(text));
};

// HMAC del email normalizado con una clave derivada del secreto de acceso y una etiqueta propia
export async function recoveryEmailHash(email: string, secret: string) {
  return hex(await hmac(await hmac(encoder.encode(secret), 'jf-recuperacion-email:v1'), email));
}
export const recoveryIpHash = (ip: string, secret: string) => hmacIp(ip, secret, 'jf-recuperacion-ip:v1');

const randomHex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
const iso = (time: number) => new Date(time).toISOString();
// recovery_requests.requested_at usa el formato de datetime('now'): 'AAAA-MM-DD HH:MM:SS' (UTC)
const dbTime = (time: number) => iso(time).slice(0, 19).replace('T', ' ');
const HOUR = 3_600_000;

// Admite la solicitud solo si entra en los cuatro límites: cuenta e inserta en una sola sentencia, y el
// batch borra antes lo de más de 48 horas. Devuelve el número de la solicitud, o null si no entra
export async function admitRecovery(db: D1Database, emailHash: string, ipHash: string, now = Date.now(), limits = RECOVERY_LIMITS) {
  const [, admitted] = await db.batch<{ id: number }>([
    db.prepare('DELETE FROM recovery_requests WHERE requested_at < ?1').bind(dbTime(now - limits.keepHours * HOUR)),
    db.prepare(`INSERT INTO recovery_requests (email_hash, ip_hash, requested_at)
      SELECT ?1, ?2, ?3
      WHERE (SELECT count(*) FROM recovery_requests WHERE email_hash = ?1 AND requested_at > ?4) < ?6
        AND (SELECT count(*) FROM recovery_requests WHERE email_hash = ?1 AND requested_at > ?5) < ?7
        AND (SELECT count(*) FROM recovery_requests WHERE ip_hash = ?2 AND requested_at > ?4) < ?8
        AND (SELECT count(*) FROM recovery_requests WHERE requested_at > ?4) < ?9
      RETURNING id`)
      .bind(emailHash, ipHash, dbTime(now), dbTime(now - HOUR), dbTime(now - 24 * HOUR),
        limits.perEmailHour, limits.perEmailDay, limits.perIpHour, limits.globalHour),
  ]);
  const row = admitted.results?.[0];
  return row ? Number(row.id) : null;
}

export type RecoverySend = { status: 'pendiente' | 'omitido'; id: string } | { status: 'sin_pedidos' };

// Crea el envío de recuperación en un solo batch: decide el cupo, carga hasta 20 pedidos con derecho a
// descargar (del más reciente al más antiguo, con su access_version actual) y cierra el contenido.
// Sin pedidos con derecho no crea nada; sin cupo queda 'omitido', sin pedidos cargados
export async function createRecoverySend(db: D1Database, requestId: number, emailHash: string, email: string,
  now = Date.now(), limits = RECOVERY_SEND_LIMITS): Promise<RecoverySend> {
  const id = randomHex();
  const at = iso(now);
  const results = await db.batch<any>([
    db.prepare(`INSERT INTO email_log (id, kind, recovery_request_id, email_hash, send_key, status, attempts, next_attempt_at, error_class, created_at, updated_at)
      SELECT ?1, 'recuperacion', CAST(?2 AS INTEGER), ?3, ?4,
        CASE WHEN q.ok THEN 'pendiente' ELSE 'omitido' END, 0,
        CASE WHEN q.ok THEN ?5 END, CASE WHEN q.ok THEN NULL ELSE 'cupo' END, ?5, ?5
      FROM (SELECT (
          (SELECT count(*) FROM email_log WHERE kind = 'recuperacion' AND status <> 'omitido' AND created_at > ?7) < ?9
          AND (SELECT count(*) FROM email_log WHERE kind = 'recuperacion' AND status <> 'omitido' AND created_at > ?8) < ?10
          AND (SELECT count(*) FROM email_log WHERE status <> 'omitido' AND (created_at > ?7 OR last_attempt_at > ?7)) < ?11
        ) AS ok) q
      WHERE EXISTS (SELECT 1 FROM orders o WHERE o.buyer_email = ?6 AND ${ENTITLED})`)
      .bind(id, requestId, emailHash, randomHex(), at, email, iso(now - 24 * HOUR), iso(now - HOUR),
        limits.perDay, limits.perHour, limits.totalDay),
    db.prepare(`INSERT INTO email_log_orders (email_id, order_id, access_version, position)
      SELECT ?1, ranked.id, ranked.access_version, ranked.position FROM (
        SELECT o.id, o.access_version, row_number() OVER (ORDER BY o.paid_at DESC, o.created_at DESC, o.id DESC) AS position
        FROM orders o WHERE o.buyer_email = ?2 AND ${ENTITLED}) ranked
      WHERE ranked.position <= ?3 AND EXISTS (SELECT 1 FROM email_log e WHERE e.id = ?1 AND e.status = 'pendiente')`)
      .bind(id, email, MAX_RECOVERY_ORDERS),
    db.prepare(`UPDATE email_log SET content_sealed_at = ?2, order_count = (SELECT count(*) FROM email_log_orders WHERE email_id = ?1), updated_at = ?2
      WHERE id = ?1 AND status = 'pendiente'`).bind(id, at),
    db.prepare('SELECT status FROM email_log WHERE id = ?1').bind(id),
  ]);
  const status = results[3].results?.[0]?.status;
  return status === 'pendiente' || status === 'omitido' ? { status, id } : { status: 'sin_pedidos' };
}

export type RecoveryResult = AttemptResult | { result: 'email_invalido' | 'sin_ip' | 'limitado' | 'sin_pedidos' | 'omitido' | 'error' };

// Una solicitud de /mis-compras, completa. Corre después de responder y nunca lanza; el resultado solo
// sirve a las pruebas (la página responde lo mismo en todos los casos)
export async function requestRecovery(db: D1Database, config: EmailConfig | null, input: { email: string; ip: string | null },
  now = Date.now()): Promise<RecoveryResult> {
  if (!config) return { result: 'sin_configuracion' };
  const email = normalizeRecoveryEmail(input.email);
  if (!email) return { result: 'email_invalido' };
  if (!input.ip) return { result: 'sin_ip' };
  try {
    const emailHash = await recoveryEmailHash(email, config.secret);
    const requestId = await admitRecovery(db, emailHash, await recoveryIpHash(input.ip, config.secret), now);
    if (requestId === null) return { result: 'limitado' };
    const send = await createRecoverySend(db, requestId, emailHash, email, now);
    if (send.status !== 'pendiente') return { result: send.status };
    return await attemptSend(db, config, send.id, { recipient: email, now: () => now });
  } catch (failure) {
    // Solo el motivo: nunca el email, la IP ni un enlace
    console.error('No se pudo procesar la recuperación de compras:', failure instanceof Error ? failure.message : 'error');
    return { result: 'error' };
  }
}
