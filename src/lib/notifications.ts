// Bandeja de pagos por consultar (MVP, sección 4): avisos de Mercado Pago y pagos nuevos de una
// búsqueda. Cada entrada se procesa con la función única de confirmación (payments.ts).
//
// Avisos: la firma (x-signature) es obligatoria en la etapa B; sin firma o con una firma incorrecta,
// 401 y no se guarda nada. Si en la etapa F se comprueba que llegan avisos sin firma, se decide
// entonces una vía aparte. Aunque un aviso falso pasara, la confirmación consulta el pago a
// Mercado Pago: nunca se usan datos del aviso.
import { PAYMENT_ID, type MercadoPagoConfig } from './mercadopago.ts';
import { confirmPayment } from './payments.ts';

// Reserva corta de una entrada mientras se procesa en una petición (el Cron no la toma)
export const REQUEST_LEASE_MS = 5 * 60_000;
// Próximo intento de una entrada que falló, para el Cron
export const RETRY_MS = 15 * 60_000;
export const MAX_NOTIFICATION_BODY = 16 * 1024;

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const randomHex = (size: number) => [...crypto.getRandomValues(new Uint8Array(size))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

// Comparación en tiempo constante de dos textos de igual largo
function sameText(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

// Firma de Mercado Pago: x-signature = "ts=<segundos>,v1=<hex>", con v1 = HMAC-SHA256(secreto,
// "id:<data.id>;request-id:<x-request-id>;ts:<ts>;"). Las partes que no llegan se omiten del texto.
// data.id va en minúsculas si es alfanumérico (documentación de Webhooks de Mercado Pago)
export async function validSignature(secret: string, header: string | null, requestId: string | null, dataId: string | null) {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(',').map((part) => part.split('=').map((value) => value.trim())).filter((pair) => pair.length === 2));
  const ts = parts.ts;
  const v1 = parts.v1?.toLowerCase();
  if (!ts || !/^\d{1,20}$/.test(ts) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const manifest = `${dataId ? `id:${dataId.toLowerCase()};` : ''}${requestId ? `request-id:${requestId};` : ''}ts:${ts};`;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return sameText(hex(await crypto.subtle.sign('HMAC', key, encoder.encode(manifest))), v1);
}

export type NotificationOutcome = 'procesado' | 'en_curso' | 'fallo';

// Toma la entrada para esta petición (o el Cron) si no está procesada ni reservada por otro
const TAKE = `INSERT INTO payment_notifications (id, source, payment_id, type, next_check_at, lease_run)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  ON CONFLICT (id) DO UPDATE SET lease_run = excluded.lease_run, next_check_at = excluded.next_check_at
    WHERE payment_notifications.processed_at IS NULL
      AND (payment_notifications.lease_run IS NULL OR payment_notifications.next_check_at <= ?7)
  RETURNING id`;

// Las escrituras de una entrada exigen que la reserva siga siendo de quien la procesa
export const markProcessed = (db: D1Database, id: string, run: string, note: string | null = null) =>
  db.prepare(`UPDATE payment_notifications SET processed_at = datetime('now'), lease_run = NULL, next_check_at = NULL, last_error = COALESCE(?3, last_error)
    WHERE id = ?1 AND lease_run = ?2`).bind(id, run, note);

export const markFailed = (db: D1Database, id: string, run: string, error: string, now = Date.now()) =>
  db.prepare(`UPDATE payment_notifications SET attempts = attempts + 1, last_error = ?3, lease_run = NULL, next_check_at = ?4
    WHERE id = ?1 AND lease_run = ?2`).bind(id, run, error.slice(0, 300), new Date(now + RETRY_MS).toISOString());

// Pedido que quedó pagado al procesar una entrada (etapa D2.2): quien llama decide qué hacer después,
// fuera de la confirmación (la ruta de avisos manda el email de acceso dentro de waitUntil)
// paidNow: el pedido pasó a "pagado" en esta confirmación (la primera vez)
export type AfterPaid = (orderId: string, paidNow: boolean) => void;

// Procesa una entrada ya reservada: consulta el pago y lo guarda junto con la marca de procesada, en un
// solo batch. Si algo falla, anota el intento (attempts nunca baja) y devuelve el error
export async function processEntry(db: D1Database, config: MercadoPagoConfig, entry: { id: string; paymentId: string; source: 'aviso' | 'busqueda' },
  run: string, now = Date.now(), afterPaid?: AfterPaid): Promise<{ ok: boolean; error?: string }> {
  try {
    const result = await confirmPayment(db, config, entry.paymentId, entry.source, [markProcessed(db, entry.id, run)]);
    if (result.kind === 'no_existe') await markProcessed(db, entry.id, run, 'el pago no existe en Mercado Pago').run();
    // La confirmación ya quedó guardada: un error de lo que siga no la cambia
    if (afterPaid && result.kind === 'pedido' && result.orderStatus === 'paid') {
      try { afterPaid(result.orderId, result.paidNow); } catch (failure) { console.error('Después del pago:', failure instanceof Error ? failure.message : 'error'); }
    }
    return { ok: true };
  } catch (failure) {
    const error = failure instanceof Error ? failure.message : 'error';
    await markFailed(db, entry.id, run, error, now).run();
    return { ok: false, error };
  }
}

// Aviso de Mercado Pago: valida la firma, lo guarda en la bandeja y lo procesa en el momento.
// 200: procesado, ya procesado o en curso en otra petición o en el Cron. 401: firma inválida o aviso
// que no es de un pago. 500: falló (Mercado Pago reintenta y el Cron también)
export async function handleNotification(db: D1Database, config: MercadoPagoConfig | null, secret: string | undefined, request: Request,
  now = Date.now(), afterPaid?: AfterPaid): Promise<number> {
  const url = new URL(request.url);
  const dataId = url.searchParams.get('data.id');
  if (!config || !secret || !(await validSignature(secret, request.headers.get('x-signature'), request.headers.get('x-request-id'), dataId))) return 401;
  const text = await request.text().catch(() => '');
  if (text.length > MAX_NOTIFICATION_BODY) return 401;
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { return 401; }
  const type = url.searchParams.get('type') ?? body?.type;
  // Solo avisos de pagos, con el mismo número firmado en la dirección y en el cuerpo
  if (type !== 'payment' || !dataId || !PAYMENT_ID.test(dataId) || (body?.data?.id !== undefined && String(body.data.id) !== dataId)) return 401;
  const noticeId = body?.id !== undefined && body?.id !== null ? String(body.id) : request.headers.get('x-request-id');
  if (!noticeId || noticeId.length > 100) return 401;
  const id = `aviso:${noticeId}`;
  const run = `aviso-${randomHex(8)}`;
  let taken: boolean;
  try {
    const { results } = await db.prepare(TAKE)
      .bind(id, 'aviso', dataId, type, new Date(now + REQUEST_LEASE_MS).toISOString(), run, new Date(now).toISOString()).all();
    taken = results.length === 1;
  } catch (failure) {
    console.error('No se pudo guardar el aviso:', failure instanceof Error ? failure.message : 'error');
    return 500;
  }
  // Ya procesado, o reservado por otra petición o por el Cron: lo termina quien lo tiene
  if (!taken) return 200;
  const result = await processEntry(db, config, { id, paymentId: dataId, source: 'aviso' }, run, now, afterPaid);
  if (!result.ok) console.error('No se pudo procesar el aviso:', result.error);
  return result.ok ? 200 : 500;
}
