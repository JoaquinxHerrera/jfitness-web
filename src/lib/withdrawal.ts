// Botón de arrepentimiento: /arrepentimiento (Disp. 954/2025). Sin registro ni inicio de sesión.
//
// - Una solicitud lleva el email de la compra (obligatorio) y el número de operación (opcional). Se
//   registra en withdrawal_requests (migración 0010) y recibe un código que se muestra en pantalla en
//   la misma respuesta (la constancia). Además se intenta mandar por email; la constancia dice el
//   estado real del envío (pendiente, enviado o no enviado), nunca lo da por enviado antes de tiempo.
// - No se cruza con pedidos ni se decide nada automáticamente: no revoca accesos ni pide reintegros.
//   La revisión es manual (panel, vista de solo lectura) y la respuesta va por email.
// - Límites contra el abuso y la saturación, todos en la misma sentencia atómica del registro:
//   1. solicitudes: 10 por hora por IP (con la IP como HMAC), y en total 30 por hora y 100 cada 24
//      horas. Pasado un límite no se registra: la página pide usar el email o WhatsApp, que siguen
//      siendo canales válidos (procedimiento manual en docs/PROCEDIMIENTO-ARREPENTIMIENTO.md). Así la
//      tabla y las escrituras en D1 tienen un techo (100 filas por día) aunque el ataque use muchas IPs;
//   2. emails con el código: 3 cada 24 horas por dirección, 5 por hora y 10 cada 24 horas en total, y
//      ninguno si en las últimas 24 horas la tienda ya creó o intentó 50 emails o más contando todos
//      (email_log: acceso, reenvío y recuperación, más los de arrepentimiento). Sin cupo la solicitud
//      igual queda registrada ('limitado') y el código igual se muestra: el panel la marca para
//      responder a mano dentro de las 24 horas.
//      Es un límite propio de este formulario, no un control de la cuota de Resend: ningún límite de
//      la tienda frena los emails de acceso de las compras (tienen prioridad y nunca se bloquean). Lo
//      que garantiza es que un abuso del formulario no puede gastar más de 10 envíos de Resend cada 24
//      horas, y que deja de mandar antes cuando la tienda tiene mucho movimiento de emails.
// - Un solo intento de email, sin reintentos automáticos: si falla, queda 'fallido' en el panel.
// - Nunca lanza hacia la página y nunca registra en los logs el email, la IP ni el código.
import { sendSingleEmail, type EmailConfig } from './email.ts';
import { hmacIp } from './return-checks.ts';
import { SELLER, WITHDRAWAL_RESOLUTION_BUSINESS_DAYS } from './seller.ts';

export const WITHDRAWAL_LIMITS = { perIpHour: 10, globalHour: 30, globalDay: 100, emailsPerAddressDay: 3, emailsHour: 5, emailsDay: 10, storeEmailsDay: 50 };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL = 254;
const OPERATION = /^[A-Za-z0-9-]{1,64}$/;
export const CODE = /^ARR-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
// Sin 0/O, 1/I/L ni U: el código se lee y se dicta sin ambigüedades
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const HOUR = 3_600_000;

export function normalizeWithdrawalEmail(value: string) {
  const email = value.trim().toLowerCase();
  return email.length <= MAX_EMAIL && EMAIL.test(email) ? email : null;
}

// '' es "sin número"; null es un número con caracteres no válidos
export function normalizeOperation(value: string) {
  const operation = value.trim().replace(/^#/, '');
  if (!operation) return '';
  return OPERATION.test(operation) ? operation : null;
}

const randomHex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
// 8 caracteres de 30 posibles (unos 39 bits). El rechazo por módulo no importa: 256 % 30 sesga apenas
const randomCode = () => {
  const chars = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => ALPHABET[byte % ALPHABET.length]).join('');
  return `ARR-${chars.slice(0, 4)}-${chars.slice(4)}`;
};
const iso = (time: number) => new Date(time).toISOString();
export const withdrawalIpHash = (ip: string, secret: string) => hmacIp(ip, secret, 'jf-arrepentimiento-ip:v1');

export type WithdrawalRecord =
  | { status: 'registrada'; id: string; code: string; createdAt: string; emailStatus: 'pendiente' | 'limitado' | 'sin_configuracion' }
  | { status: 'limitada' | 'error' };

// Registra la solicitud y decide en la misma sentencia si le toca email (cupos de arriba). Sin secreto
// válido no hay HMAC de la IP: la solicitud se registra igual, sin límite por IP
export async function registerWithdrawal(db: D1Database, config: EmailConfig | null, input: { email: string; operation: string | null; ip: string | null },
  secret: string | null, now = Date.now(), limits = WITHDRAWAL_LIMITS): Promise<WithdrawalRecord> {
  try {
    const ipHash = input.ip && secret ? await withdrawalIpHash(input.ip, secret) : null;
    const at = iso(now);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const id = randomHex();
      const code = randomCode();
      try {
        const row = await db.prepare(`INSERT INTO withdrawal_requests (id, code, email, operation, ip_hash, created_at, email_status, updated_at)
          SELECT ?1, ?2, ?3, ?4, ?5, ?6,
            CASE
              WHEN ?7 = 0 THEN 'sin_configuracion'
              WHEN (SELECT count(*) FROM withdrawal_requests WHERE email = ?3 AND created_at > ?8 AND email_status IN ('pendiente', 'enviado', 'fallido')) >= ?10
                OR (SELECT count(*) FROM withdrawal_requests WHERE created_at > ?9 AND email_status IN ('pendiente', 'enviado', 'fallido')) >= ?11
                OR (SELECT count(*) FROM withdrawal_requests WHERE created_at > ?8 AND email_status IN ('pendiente', 'enviado', 'fallido')) >= ?13
                -- Cede ante los demás emails de la tienda (mismo criterio que la recuperación: creados o intentados)
                OR (SELECT count(*) FROM email_log WHERE status <> 'omitido' AND (created_at > ?8 OR last_attempt_at > ?8))
                  + (SELECT count(*) FROM withdrawal_requests WHERE created_at > ?8 AND email_status IN ('pendiente', 'enviado', 'fallido')) >= ?16
                THEN 'limitado'
              ELSE 'pendiente'
            END, ?6
          WHERE (?5 IS NULL OR (SELECT count(*) FROM withdrawal_requests WHERE ip_hash = ?5 AND created_at > ?9) < ?12)
            AND (SELECT count(*) FROM withdrawal_requests WHERE created_at > ?9) < ?14
            AND (SELECT count(*) FROM withdrawal_requests WHERE created_at > ?8) < ?15
          RETURNING email_status`)
          .bind(id, code, input.email, input.operation, ipHash, at, config ? 1 : 0, iso(now - 24 * HOUR), iso(now - HOUR),
            limits.emailsPerAddressDay, limits.emailsHour, limits.perIpHour, limits.emailsDay, limits.globalHour, limits.globalDay, limits.storeEmailsDay)
          .first<{ email_status: 'pendiente' | 'limitado' | 'sin_configuracion' }>();
        if (!row) return { status: 'limitada' };
        return { status: 'registrada', id, code, createdAt: at, emailStatus: row.email_status };
      } catch (failure) {
        // Código repetido (muy improbable): se prueba con otro
        if (failure instanceof Error && /UNIQUE/i.test(failure.message) && attempt < 2) continue;
        throw failure;
      }
    }
    return { status: 'error' };
  } catch (failure) {
    console.error('No se pudo registrar la solicitud de arrepentimiento:', failure instanceof Error ? failure.message : 'error');
    return { status: 'error' };
  }
}

// Fecha y hora argentinas, para la página y el email
export function argentinaTime(isoTime: string) {
  return new Intl.DateTimeFormat('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(isoTime));
}

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function withdrawalMessage(code: string, createdAt: string, operation: string | null, storeUrl: string) {
  const when = argentinaTime(createdAt);
  const policy = `${storeUrl}/arrepentimiento`;
  const subject = `Recibimos tu solicitud de arrepentimiento (código ${code})`;
  const lines = [
    'Recibimos tu solicitud de arrepentimiento.', '',
    `Código de la solicitud: ${code}`,
    `Fecha y hora de recepción: ${when} (hora argentina)`,
    ...(operation ? [`Número de operación informado: ${operation}`] : []), '',
    `Vamos a revisarla y te vamos a responder desde ${SELLER.email}. Si respondés este email, la respuesta nos llega a esa dirección.`,
    `Si corresponde un reintegro, lo vamos a resolver e iniciar dentro de los ${WITHDRAWAL_RESOLUTION_BUSINESS_DAYS} días hábiles desde que recibimos la solicitud completa. La acreditación posterior depende de Mercado Pago o de PayPal y del medio de pago que usaste.`,
    'Si necesitamos algún dato para identificar la compra, te lo vamos a pedir por este medio.', '',
    `Política de arrepentimiento y devoluciones: ${policy}`,
    `Consultas: ${SELLER.email} o WhatsApp ${SELLER.whatsapp}, ${SELLER.hours}.`, '',
    'Si no hiciste esta solicitud, respondé este email y la anulamos.', '',
    `${SELLER.brand} (${SELLER.name}, CUIT ${SELLER.cuit})`,
  ];
  const html = `<p>Recibimos tu solicitud de arrepentimiento.</p>`
    + `<p><strong>Código de la solicitud: ${escapeHtml(code)}</strong><br>Fecha y hora de recepción: ${escapeHtml(when)} (hora argentina)`
    + (operation ? `<br>Número de operación informado: ${escapeHtml(operation)}` : '') + '</p>'
    + `<p>Vamos a revisarla y te vamos a responder desde ${escapeHtml(SELLER.email)}. Si respondés este email, la respuesta nos llega a esa dirección.</p>`
    + `<p>Si corresponde un reintegro, lo vamos a resolver e iniciar dentro de los ${WITHDRAWAL_RESOLUTION_BUSINESS_DAYS} días hábiles desde que recibimos la solicitud completa. La acreditación posterior depende de Mercado Pago o de PayPal y del medio de pago que usaste.</p>`
    + '<p>Si necesitamos algún dato para identificar la compra, te lo vamos a pedir por este medio.</p>'
    + `<p><a href="${escapeHtml(policy)}">Política de arrepentimiento y devoluciones</a><br>Consultas: ${escapeHtml(SELLER.email)} o WhatsApp ${escapeHtml(SELLER.whatsapp)}, ${escapeHtml(SELLER.hours)}.</p>`
    + '<p>Si no hiciste esta solicitud, respondé este email y la anulamos.</p>'
    + `<p>${escapeHtml(SELLER.brand)} (${escapeHtml(SELLER.name)}, CUIT ${escapeHtml(SELLER.cuit)})</p>`;
  return { subject, text: lines.join('\n'), html };
}

export type WithdrawalEmailResult = 'enviado' | 'fallido' | 'sin_envio' | 'error';

// Manda el email con el código, una sola vez, solo si la solicitud quedó 'pendiente'. Corre después de
// responder (waitUntil) y nunca lanza. La clave de idempotencia es el id de la solicitud
export async function sendWithdrawalEmail(db: D1Database, config: EmailConfig | null, id: string, now = Date.now()): Promise<WithdrawalEmailResult> {
  if (!config) return 'sin_envio';
  try {
    const row = await db.prepare("SELECT code, email, operation, created_at FROM withdrawal_requests WHERE id = ?1 AND email_status = 'pendiente'")
      .bind(id).first<{ code: string; email: string; operation: string | null; created_at: string }>();
    if (!row) return 'sin_envio';
    const outcome = await sendSingleEmail(config, `arrepentimiento-${id}`, row.email, withdrawalMessage(row.code, row.created_at, row.operation, config.storeUrl), SELLER.email);
    const sent = outcome.status === 'enviado';
    await db.prepare(`UPDATE withdrawal_requests SET email_status = ?2, email_error = ?3, provider_message_id = ?4, email_sent_at = ?5, updated_at = ?6
      WHERE id = ?1 AND email_status = 'pendiente'`)
      .bind(id, sent ? 'enviado' : 'fallido', sent ? null : (outcome.errorCode ?? outcome.errorClass).slice(0, 64),
        sent ? outcome.messageId : null, sent ? iso(now) : null, iso(now))
      .run();
    return sent ? 'enviado' : 'fallido';
  } catch (failure) {
    console.error('No se pudo enviar el email de arrepentimiento:', failure instanceof Error ? failure.message : 'error');
    return 'error';
  }
}

export type WithdrawalReceipt = { code: string; created_at: string; email_status: 'pendiente' | 'enviado' | 'fallido' | 'limitado' | 'sin_configuracion' };

// Para la constancia: el código, la fecha y el estado real del email, nunca la dirección
export async function findWithdrawal(db: D1Database, code: string) {
  if (!CODE.test(code)) return null;
  return db.prepare('SELECT code, created_at, email_status FROM withdrawal_requests WHERE code = ?1').bind(code).first<WithdrawalReceipt>();
}
