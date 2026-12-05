// Email de acceso y de recuperación (MVP, etapa D, sección 7). Núcleo de envío (D2.1): crea un envío
// lógico con su contenido cerrado, lo reserva, lo manda a Resend y guarda el resultado. Desde D2.2 lo
// usan el retorno y los avisos (sendAccessEmail, dentro de waitUntil) y el Cron (email-queue.ts).
//
// Fuente de verdad: email_log y email_log_orders (migraciones 0007 y 0008). Nunca se guardan emails en
// claro, credenciales, enlaces, asuntos, cuerpos, respuestas del proveedor ni secretos; tampoco se
// devuelven en los resultados. La API key solo viaja en el encabezado Authorization.
//
// Garantía: entrega al menos una vez. Cada envío lógico repite su send_key en todos sus intentos
// (Idempotency-Key), y Resend descarta un duplicado con la misma clave solo dentro de sus 24 horas.
import { CREDENTIAL, accessLink, signCredential, validSecret } from './access.ts';
import { ENTITLED } from './downloads.ts';

// Resend: POST /emails. Solo las pruebas cambian la API, y solo hacia un servidor local
const DEFAULT_API = 'https://api.resend.com';
const LOCAL_API = /^http:\/\/127\.0\.0\.1:\d{2,5}$/;
// Tope de cada llamada al proveedor (diseño aprobado de la etapa D), muy por debajo de la reserva
export const EMAIL_TIMEOUT_MS = 15_000;
export const LEASE_MINUTES = 10;
// Reintentos de los emails de acceso: en las primeras 24 horas, a los 15 y 30 minutos y a 1, 2, 4 y
// 8 horas de cada intento fallido; después uno por día, hasta 7 días desde que se creó el envío
export const RETRY_MINUTES = [15, 30, 60, 120, 240, 480];
const DAY_MS = 86_400_000;
export const MAX_AGE_MS = 7 * DAY_MS;

const ORDER_ID = /^[0-9a-f]{32}$/;
const SEND_ID = ORDER_ID;
// La tienda: https, o http solo en esta máquina (pruebas y desarrollo)
const STORE_URL = /^(https:\/\/[a-z0-9.-]+(:\d{1,5})?|http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?)$/i;
// Remitente: "email" o "Nombre <email>", sin saltos de línea
const FROM = /^([^<>\r\n]{1,100} <[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL = 254;
const MESSAGE_ID = /^[A-Za-z0-9-]{1,64}$/;
const ERROR_NAME = /^[a-z_]{1,48}$/;

export interface EmailConfig {
  apiKey: string;
  api: string;
  from: string;
  storeUrl: string;
  secret: string;
  timeoutMs: number;
  // Solo el Cron (etapa D2.2) y las pruebas: un fetch propio (presupuesto de llamadas)
  fetch?: typeof fetch;
}

// null si falta algo o no tiene la forma esperada: sin configuración no se reserva ni se intenta nada,
// y el envío queda pendiente para cuando la haya
export function emailConfig(env: { RESEND_API_KEY?: string; EMAIL_FROM?: string; STORE_URL?: string; ACCESS_TOKEN_SECRET?: string; RESEND_API_BASE?: string }): EmailConfig | null {
  const apiKey = env.RESEND_API_KEY?.trim() ?? '';
  const from = env.EMAIL_FROM?.trim() ?? '';
  const storeUrl = env.STORE_URL?.trim().replace(/\/+$/, '') ?? '';
  const secret = env.ACCESS_TOKEN_SECRET;
  if (!apiKey || /\s/.test(apiKey) || !FROM.test(from) || !STORE_URL.test(storeUrl) || !validSecret(secret)) return null;
  const api = env.RESEND_API_BASE && LOCAL_API.test(env.RESEND_API_BASE) ? env.RESEND_API_BASE : DEFAULT_API;
  return { apiKey, api, from, storeUrl, secret, timeoutMs: EMAIL_TIMEOUT_MS };
}

const randomHex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
const iso = (time: number) => new Date(time).toISOString();

// ---------------------------------------------------------------------------------------------------
// Creación del email de acceso de un pedido
// ---------------------------------------------------------------------------------------------------

// Un solo batch crea el envío, carga su pedido y cierra el contenido. Solo si el pedido hoy tiene derecho
// a descargar, se pagó desde la fecha de corte (datetime() en los dos lados; un paid_at vacío no entra)
// y todavía no tiene su email de acceso. Si no corresponde, el batch no cambia nada.
export async function createAccessSend(db: D1Database, orderId: string, now = Date.now()) {
  if (!ORDER_ID.test(orderId)) return { created: false as const };
  const id = randomHex();
  const at = iso(now);
  const [inserted] = await db.batch([
    db.prepare(`INSERT INTO email_log (id, kind, order_id, send_key, status, attempts, next_attempt_at, created_at, updated_at)
      SELECT ?1, 'acceso', o.id, ?2, 'pendiente', 0, ?3, ?3, ?3
      FROM orders o JOIN email_settings s ON s.id = 1
      WHERE o.id = ?4 AND o.paid_at IS NOT NULL AND datetime(o.paid_at) >= datetime(s.access_emails_since) AND ${ENTITLED}
        AND NOT EXISTS (SELECT 1 FROM email_log e WHERE e.kind = 'acceso' AND e.order_id = o.id)`)
      .bind(id, randomHex(), at, orderId),
    db.prepare(`INSERT INTO email_log_orders (email_id, order_id, access_version, position)
      SELECT e.id, e.order_id, o.access_version, 1 FROM email_log e JOIN orders o ON o.id = e.order_id WHERE e.id = ?1`).bind(id),
    db.prepare('UPDATE email_log SET content_sealed_at = ?2, order_count = 1, updated_at = ?2 WHERE id = ?1').bind(id, at),
  ]);
  return inserted.meta.changes === 1 ? { created: true as const, id } : { created: false as const };
}

// Reenvío administrativo del acceso (etapa E3, migración 0009): siempre un envío lógico NUEVO, de tipo
// 'reenvio', con el enlace de la access_version actual. No modifica ni borra los envíos anteriores, no usa
// la fecha de corte y no se reintenta solo (si falla, se puede volver a reenviar). Solo si el pedido hoy
// tiene derecho a descargar y no hay otro reenvío del mismo pedido sin terminar (evita un doble clic)
export async function createResendSend(db: D1Database, orderId: string, now = Date.now()) {
  if (!ORDER_ID.test(orderId)) return { created: false as const };
  const id = randomHex();
  const at = iso(now);
  const [inserted] = await db.batch([
    db.prepare(`INSERT INTO email_log (id, kind, order_id, send_key, status, attempts, next_attempt_at, created_at, updated_at)
      SELECT ?1, 'reenvio', o.id, ?2, 'pendiente', 0, ?3, ?3, ?3 FROM orders o
      WHERE o.id = ?4 AND ${ENTITLED}
        AND NOT EXISTS (SELECT 1 FROM email_log e WHERE e.kind = 'reenvio' AND e.order_id = o.id AND e.status IN ('pendiente', 'enviando'))`)
      .bind(id, randomHex(), at, orderId),
    db.prepare(`INSERT INTO email_log_orders (email_id, order_id, access_version, position)
      SELECT e.id, e.order_id, o.access_version, 1 FROM email_log e JOIN orders o ON o.id = e.order_id WHERE e.id = ?1`).bind(id),
    db.prepare('UPDATE email_log SET content_sealed_at = ?2, order_count = 1, updated_at = ?2 WHERE id = ?1').bind(id, at),
  ]);
  return inserted.meta.changes === 1 ? { created: true as const, id } : { created: false as const };
}

// ---------------------------------------------------------------------------------------------------
// Clasificación de las respuestas de Resend (docs/api-reference/errors, consultada el 23/11/2026)
// ---------------------------------------------------------------------------------------------------

export type ErrorClass = 'temporal' | 'incierto' | 'limite' | 'autenticacion' | 'configuracion' | 'direccion' | 'contenido' | 'revocado' | 'sin_acceso';

// Se reintentan con la misma clave. Las tres primeras además pausan la corrida del Cron: son de la
// cuenta, la configuración o la cuota, y fallarían igual con los demás envíos
const RETRY = new Set<ErrorClass>(['temporal', 'incierto', 'limite', 'autenticacion', 'configuracion']);
const PAUSE = new Set<ErrorClass>(['limite', 'autenticacion', 'configuracion']);

export function classifyResponse(status: number, name: string | null): ErrorClass {
  if (status === 400) return name === 'invalid_idempotency_key' ? 'configuracion' : 'contenido';
  if (status === 401) return 'autenticacion';
  // 403 validation_error: remitente o dominio no verificado, o envío de prueba a otra dirección.
  // Los demás 403 (restricted_api_key, suspended_api_key, invalid_permission) son de la clave
  if (status === 403) return name === 'validation_error' ? 'configuracion' : 'autenticacion';
  if (status === 404 || status === 405) return 'configuracion';
  if (status === 409) {
    // Otro pedido con la misma clave sigue en curso: el resultado de este intento es incierto
    if (name === 'concurrent_idempotent_requests') return 'incierto';
    // La clave ya se usó con otro cuerpo en las últimas 24 horas: el contenido no es determinista
    if (name === 'invalid_idempotent_request') return 'configuracion';
    return 'temporal';
  }
  if (status === 422) return 'contenido';
  if (status === 429) return 'limite';
  if (status >= 500) return 'temporal';
  return 'incierto';
}

// Próximo intento de un email de acceso después de su intento número `attempts`; null si ya no entra
// en los 7 días desde su creación (agotado)
export function nextRetry(createdAt: string, attempts: number, failedAt: number) {
  const delay = attempts >= 1 && attempts <= RETRY_MINUTES.length ? RETRY_MINUTES[attempts - 1] * 60_000 : DAY_MS;
  const next = failedAt + delay;
  return next > Date.parse(createdAt) + MAX_AGE_MS ? null : next;
}

// ---------------------------------------------------------------------------------------------------
// Reserva, envío y cierre de un intento
// ---------------------------------------------------------------------------------------------------

interface ContentRow {
  order_id: string;
  sealed_version: number;
  current_version: number;
  entitled: number;
  buyer_email: string;
}

export interface Claim {
  id: string;
  kind: 'acceso' | 'recuperacion' | 'reenvio';
  sendKey: string;
  attempts: number;
  createdAt: string;
  leaseId: string;
  // Contenido cerrado del envío, con el estado actual de cada pedido, leído en el mismo batch
  content: ContentRow[];
}

// Envíos que se pueden tomar (?1 = ahora): un pendiente vencido; un acceso fallido vencido; o un acceso
// cuya reserva venció (el proceso que lo tenía murió: su resultado es incierto y se reintenta con la
// misma clave). Nunca uno sin contenido cerrado (además lo rechaza la migración 0008)
export const CLAIMABLE = `content_sealed_at IS NOT NULL AND (
  (status = 'pendiente' AND next_attempt_at <= ?1)
  OR (kind = 'acceso' AND status = 'fallido' AND next_attempt_at <= ?1)
  OR (kind = 'acceso' AND status = 'enviando' AND lease_until <= ?1))`;

// Toma el envío con un lease_id nuevo, por 10 minutos, cuenta el intento y lee su contenido: un solo
// batch (una llamada). La lectura solo devuelve filas si la reserva quedó con este lease_id
export async function claimSend(db: D1Database, id: string, now = Date.now()): Promise<Claim | null> {
  if (!SEND_ID.test(id)) return null;
  const leaseId = randomHex();
  const [claimed, content] = await db.batch<any>([
    db.prepare(`UPDATE email_log SET status = 'enviando', lease_id = ?3, lease_until = ?4, attempts = attempts + 1,
        last_attempt_at = ?1, next_attempt_at = NULL, updated_at = ?1
      WHERE id = ?2 AND ${CLAIMABLE}
      RETURNING id, kind, send_key, attempts, created_at`)
      .bind(iso(now), id, leaseId, iso(now + LEASE_MINUTES * 60_000)),
    db.prepare(`SELECT lo.order_id, lo.access_version AS sealed_version, o.access_version AS current_version,
        (CASE WHEN ${ENTITLED} THEN 1 ELSE 0 END) AS entitled, o.buyer_email
      FROM email_log_orders lo JOIN orders o ON o.id = lo.order_id
      WHERE lo.email_id = ?1 AND EXISTS (SELECT 1 FROM email_log e WHERE e.id = ?1 AND e.lease_id = ?2)
      ORDER BY lo.position`).bind(id, leaseId),
  ]);
  const row = claimed.results?.[0];
  if (!row) return null;
  return { id: row.id, kind: row.kind, sendKey: row.send_key, attempts: Number(row.attempts), createdAt: row.created_at, leaseId, content: content.results ?? [] };
}

export type Outcome =
  | { status: 'enviado'; messageId: string | null }
  | { status: 'fallido' | 'rechazado' | 'cancelado' | 'agotado'; errorClass: ErrorClass; errorCode: string | null };

// Guarda el resultado solo si la reserva sigue siendo la misma (mismo lease_id y todavía enviando):
// un proceso viejo nunca cierra una reserva nueva. Devuelve el estado guardado, o null si la reserva
// ya no era suya
export async function finishSend(db: D1Database, claim: Claim, outcome: Outcome, now = Date.now()) {
  const at = iso(now);
  let status: string = outcome.status;
  let next: string | null = null;
  if (outcome.status === 'fallido' && claim.kind === 'acceso') {
    const retry = nextRetry(claim.createdAt, claim.attempts, now);
    if (retry === null) status = 'agotado';
    else next = iso(retry);
  }
  const sent = outcome.status === 'enviado';
  const result = await db.prepare(`UPDATE email_log SET status = ?3, lease_id = NULL, lease_until = NULL, next_attempt_at = ?4,
      error_class = ?5, error_code = ?6, provider_message_id = ?7, sent_at = ?8, updated_at = ?9
    WHERE id = ?1 AND lease_id = ?2 AND status = 'enviando'`)
    .bind(claim.id, claim.leaseId, status, next,
      sent ? null : outcome.errorClass, sent ? null : outcome.errorCode,
      sent ? outcome.messageId : null, sent ? at : null, at)
    .run();
  return result.meta.changes === 1 ? status : null;
}


const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Mensaje determinista: el mismo envío produce siempre el mismo cuerpo (Resend rechaza con 409 una
// clave repetida con otro cuerpo). Solo enlaces: sin imágenes ni seguimiento. Un reenvío (etapa E3) usa
// el mismo mensaje que el email de acceso
export function buildMessage(kind: Claim['kind'], storeUrl: string, links: string[]) {
  const recovery = `${storeUrl}/mis-compras`;
  if (kind === 'acceso' || kind === 'reenvio') {
    const subject = 'Tu compra en JFitness: enlace de descarga';
    const text = ['¡Gracias por tu compra!', '', 'Para descargar tus archivos, abrí este enlace:', links[0], '',
      'El enlace es personal: no lo compartas.', `Si lo perdés, podés pedirlo de nuevo en ${recovery}`, '', 'JFitness'].join('\n');
    const html = `<p>¡Gracias por tu compra!</p><p>Para descargar tus archivos, abrí este enlace:</p>`
      + `<p><a href="${escapeHtml(links[0])}">Descargar mi compra</a></p>`
      + `<p>El enlace es personal: no lo compartas. Si lo perdés, podés pedirlo de nuevo en <a href="${escapeHtml(recovery)}">${escapeHtml(recovery)}</a>.</p><p>JFitness</p>`;
    return { subject, text, html };
  }
  const subject = 'Tus compras en JFitness: enlaces de descarga';
  const text = ['Estos son los enlaces de descarga de tus compras, de la más reciente a la más antigua:', '',
    ...links.map((link, index) => `Compra ${index + 1}: ${link}`), '', 'Los enlaces son personales: no los compartas.',
    'Si no pediste este email, podés ignorarlo.', '', 'JFitness'].join('\n');
  const html = '<p>Estos son los enlaces de descarga de tus compras, de la más reciente a la más antigua:</p><ul>'
    + links.map((link, index) => `<li><a href="${escapeHtml(link)}">Compra ${index + 1}</a></li>`).join('')
    + '</ul><p>Los enlaces son personales: no los compartas. Si no pediste este email, podés ignorarlo.</p><p>JFitness</p>';
  return { subject, text, html };
}

const validEmail = (value: string | null | undefined): value is string => !!value && value.length <= MAX_EMAIL && EMAIL.test(value);

// Llamada a Resend. Nunca lanza: devuelve el resultado ya clasificado
async function post(config: EmailConfig, sendKey: string, body: unknown): Promise<Outcome> {
  let response: Response;
  try {
    response = await (config.fetch ?? fetch)(`${config.api}/emails`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json', 'idempotency-key': sendKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    // Sin respuesta: el pedido pudo haber llegado. Se reintenta con la misma clave
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { status: 'fallido', errorClass: 'incierto', errorCode: timedOut ? 'tiempo_agotado' : 'sin_respuesta' };
  }
  const data: any = await response.json().catch(() => null);
  if (response.ok) {
    // Enviado solo con un id de mensaje con la forma esperada. Un 2xx sin él no confirma el envío: es
    // incierto y se reintenta con la misma clave, así Resend devuelve la respuesta guardada sin entregar
    // otra vez (dentro de sus 24 horas)
    if (typeof data?.id === 'string' && MESSAGE_ID.test(data.id)) return { status: 'enviado', messageId: data.id };
    return { status: 'fallido', errorClass: 'incierto', errorCode: 'respuesta_sin_id' };
  }
  // Forma del cuerpo de error no documentada en la página de errores: se usa el campo name si tiene la
  // forma de un tipo de error; si no, el código HTTP
  const name = typeof data?.name === 'string' && ERROR_NAME.test(data.name) ? data.name : null;
  const errorClass = classifyResponse(response.status, name);
  return { status: RETRY.has(errorClass) ? 'fallido' : 'rechazado', errorClass, errorCode: name ?? `http_${response.status}` };
}

// Un email suelto, fuera de email_log (constancia del botón de arrepentimiento, withdrawal.ts): un solo
// intento con la clave dada, sin reintentos. replyTo: adónde van las respuestas. Nunca lanza
export function sendSingleEmail(config: EmailConfig, sendKey: string, to: string, message: { subject: string; text: string; html: string }, replyTo?: string) {
  if (!validEmail(to) || (replyTo !== undefined && !validEmail(replyTo))) {
    return Promise.resolve<Outcome>({ status: 'rechazado', errorClass: 'direccion', errorCode: 'direccion_invalida' });
  }
  return post(config, sendKey, { from: config.from, to: [to], ...(replyTo ? { reply_to: replyTo } : {}), ...message });
}

export type AttemptResult =
  | { result: 'sin_configuracion' | 'no_reservado' }
  | { result: 'reserva_perdida' | Outcome['status']; errorClass: ErrorClass | null; pause: boolean };

// Un intento completo de un envío. options.recipient: solo para recuperaciones (su dirección no se
// guarda en la base; la trae quien la pidió). options.now: reloj de las pruebas
export async function attemptSend(db: D1Database, config: EmailConfig | null, id: string,
  options: { recipient?: string; now?: () => number } = {}): Promise<AttemptResult> {
  if (!config) return { result: 'sin_configuracion' };
  const clock = options.now ?? Date.now;
  const claim = await claimSend(db, id, clock());
  if (!claim) return { result: 'no_reservado' };

  const outcome = await deliver(config, claim, options.recipient);
  const stored = await finishSend(db, claim, outcome, clock());
  const errorClass = outcome.status === 'enviado' ? null : outcome.errorClass;
  if (stored === null) return { result: 'reserva_perdida', errorClass, pause: false };
  return { result: stored as Outcome['status'], errorClass, pause: errorClass !== null && PAUSE.has(errorClass) };
}

// Email de acceso de un pedido recién confirmado como pagado (etapa D2.2). Corre aparte, dentro de
// waitUntil: la confirmación del pago ya terminó y nunca depende de esto. Nunca lanza.
// Sin configuración de email no hace nada (ni siquiera crea el envío): cuando la haya, el Cron crea
// los envíos que falten de pedidos pagados desde la fecha de corte (email-queue.ts)
export async function sendAccessEmail(db: D1Database, config: EmailConfig | null, orderId: string): Promise<AttemptResult | { result: 'sin_envio' | 'error' }> {
  if (!config) return { result: 'sin_configuracion' };
  try {
    const created = await createAccessSend(db, orderId);
    if (!created.created) return { result: 'sin_envio' };
    return await attemptSend(db, config, created.id);
  } catch (failure) {
    // Solo el motivo: nunca el email, el enlace ni la clave. Lo que quedó a medias lo retoma el Cron
    console.error('No se pudo enviar el email de acceso:', failure instanceof Error ? failure.message : 'error');
    return { result: 'error' };
  }
}

// Revalida el contenido (leído al reservar), arma el mensaje y lo manda. Si algún pedido dejó de tener
// derecho a descargar o cambió su access_version, el envío completo se cancela: nunca se manda un enlace
// inválido
async function deliver(config: EmailConfig, claim: Claim, recipient: string | undefined): Promise<Outcome> {
  const rows = claim.content;
  if (!rows.length) return { status: 'cancelado', errorClass: 'contenido', errorCode: 'sin_pedidos' };
  if (rows.some((row) => Number(row.current_version) !== Number(row.sealed_version))) {
    return { status: 'cancelado', errorClass: 'revocado', errorCode: null };
  }
  if (rows.some((row) => Number(row.entitled) !== 1)) return { status: 'cancelado', errorClass: 'sin_acceso', errorCode: null };

  // Acceso y reenvío van a la dirección del pedido; una recuperación, a la de quien la pidió
  const toOrder = claim.kind !== 'recuperacion';
  const to = toOrder ? rows[0].buyer_email : recipient;
  if (!validEmail(to)) {
    // Acceso o reenvío: la dirección del pedido no es válida (definitivo). Recuperación: falta la dirección
    return toOrder
      ? { status: 'rechazado', errorClass: 'direccion', errorCode: 'direccion_invalida' }
      : { status: 'fallido', errorClass: 'contenido', errorCode: 'sin_destinatario' };
  }
  const links: string[] = [];
  for (const row of rows) {
    const credential = await signCredential(config.secret, row.order_id, Number(row.sealed_version));
    if (!CREDENTIAL.test(credential)) return { status: 'cancelado', errorClass: 'contenido', errorCode: 'credencial' };
    links.push(accessLink(config.storeUrl, credential));
  }
  const message = buildMessage(claim.kind, config.storeUrl, links);
  return post(config, claim.sendKey, { from: config.from, to: [to], ...message });
}
