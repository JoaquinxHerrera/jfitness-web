// Datos y acciones del panel mínimo (MVP, etapas E2 a E4). Sin dependencias del Worker: recibe la base,
// así lo prueban las pruebas sin levantarlo. Las rutas (orders.ts) agregan sesión, CSRF y auditoría.
//
// - E2, solo lectura: pedidos, pagos en revisión, avisos fallidos y emails no enviados.
// - E3, acciones de acceso: reenviar (un envío lógico nuevo, tipo 'reenvio', migración 0009), revocar
//   (sube access_version) y bloquear o desbloquear un ítem.
// - E4, restitución por contracargo resuelto a favor (sección 8 del MVP): la única acción manual de
//   acceso. Re-consulta el pago, exige motivo y evidencia, y la base la valida con sus disparadores (0005).
//   No hay acción para deshacerla.
import { ENTITLED } from '../../src/lib/downloads.ts';
import { attemptSend, createResendSend, type EmailConfig } from '../../src/lib/email.ts';
import { getPayment, PAYMENT_ID, type MercadoPagoConfig } from '../../src/lib/mercadopago.ts';
import { applyPayment, ORDER_STATUS_SQL } from '../../src/lib/payments.ts';
import { randomHex } from './crypto.ts';

export const ORDER_ID = /^[0-9a-f]{32}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const LIST_LIMIT = 50;
export const ORDER_STATES = ['pending', 'paid', 'disputed', 'charged_back', 'refunded'] as const;

// ---------------------------------------------------------------------------------------------------
// E2: lecturas
// ---------------------------------------------------------------------------------------------------

export interface OrderRow {
  id: string;
  status: string;
  total_cents: number;
  currency: string;
  created_at: string;
  paid_at: string | null;
  review: number;
  email_status: string | null;
}

export async function listOrders(db: D1Database, status = '') {
  const filter = (ORDER_STATES as readonly string[]).includes(status) ? status : '';
  const { results } = await db.prepare(`SELECT o.id, o.status, o.total_cents, o.currency, o.created_at, o.paid_at,
      (SELECT count(*) FROM payments p WHERE p.order_id = o.id AND p.needs_review = 1) AS review,
      (SELECT e.status FROM email_log e WHERE e.kind = 'acceso' AND e.order_id = o.id) AS email_status
    FROM orders o WHERE ?1 = '' OR o.status = ?1 ORDER BY o.created_at DESC, o.id LIMIT ?2`)
    .bind(filter, LIST_LIMIT).all<OrderRow>();
  return { filter, orders: results };
}

export async function orderDetail(db: D1Database, id: string) {
  if (!ORDER_ID.test(id)) return null;
  const [order, items, payments, sends, events] = await db.batch<any>([
    db.prepare(`SELECT id, buyer_email, status, total_cents, currency, discount_code, discount_percent, created_at, paid_at, access_version,
        (CASE WHEN ${ENTITLED} THEN 1 ELSE 0 END) AS entitled FROM orders o WHERE o.id = ?1`).bind(id),
    db.prepare(`SELECT id, product_id, product_name, unit_price_cents, blocked, download_count, last_download_at
      FROM order_items WHERE order_id = ?1 ORDER BY product_name, id`).bind(id),
    db.prepare(`SELECT payment_id, status, status_detail, amount_cents, refunded_cents, currency, valid, validation_error,
        needs_review, review_reason, chargeback_restitution_event_id, updated_at
      FROM payments WHERE order_id = ?1 ORDER BY created_at, payment_id`).bind(id),
    // Envíos con este pedido: los propios (acceso y reenvíos) y las recuperaciones que lo incluyeron
    db.prepare(`SELECT e.kind, e.status, e.attempts, e.error_class, e.error_code, e.created_at, e.sent_at
      FROM email_log e WHERE e.order_id = ?1
         OR e.id IN (SELECT email_id FROM email_log_orders WHERE order_id = ?1)
      ORDER BY e.created_at`).bind(id),
    db.prepare(`SELECT received_at, kind, source, mp_payment_id, status, status_detail, actor, reason, evidence_ref
      FROM payment_events WHERE order_id = ?1 ORDER BY received_at, rowid`).bind(id),
  ]);
  const row = order.results?.[0];
  if (!row) return null;
  return { order: row, items: items.results ?? [], payments: payments.results ?? [], sends: sends.results ?? [], events: events.results ?? [] };
}

export const reviewPayments = (db: D1Database) => db.prepare(`SELECT p.payment_id, p.order_id, p.status, p.status_detail,
    p.amount_cents, p.currency, p.valid, p.review_reason, p.updated_at
  FROM payments p WHERE p.needs_review = 1 ORDER BY p.updated_at DESC, p.payment_id LIMIT ?1`).bind(LIST_LIMIT).all<any>();

// Avisos que llevan 3 intentos o más sin procesarse (sección 4)
export const failedNotifications = (db: D1Database) => db.prepare(`SELECT id, source, payment_id, attempts, last_error, received_at, next_check_at
  FROM payment_notifications WHERE processed_at IS NULL AND attempts >= 3 ORDER BY received_at, id LIMIT ?1`).bind(LIST_LIMIT).all<any>();

// Envíos que no llegaron a mandarse, de cualquier tipo
export const UNSENT = ['fallido', 'agotado', 'rechazado', 'cancelado', 'omitido'];
export const unsentEmails = (db: D1Database) => db.prepare(`SELECT id, kind, order_id, status, attempts, error_class, error_code, created_at, updated_at
  FROM email_log WHERE status IN (${UNSENT.map(() => '?').join(', ')}) ORDER BY updated_at DESC, id LIMIT ?`)
  .bind(...UNSENT, LIST_LIMIT).all<any>();

// Cantidades para la portada del panel
export async function panelCounts(db: D1Database) {
  const row = await db.prepare(`SELECT
      (SELECT count(*) FROM orders) AS orders,
      (SELECT count(*) FROM payments WHERE needs_review = 1) AS review,
      (SELECT count(*) FROM payment_notifications WHERE processed_at IS NULL AND attempts >= 3) AS notifications,
      (SELECT count(*) FROM email_log WHERE status IN ('fallido', 'agotado', 'rechazado', 'cancelado', 'omitido')) AS unsent`).first<any>();
  return { orders: Number(row?.orders ?? 0), review: Number(row?.review ?? 0), notifications: Number(row?.notifications ?? 0), unsent: Number(row?.unsent ?? 0) };
}

// ---------------------------------------------------------------------------------------------------
// E3: acciones de acceso
// ---------------------------------------------------------------------------------------------------

export type ResendResult =
  | { ok: true; result: string }
  | { ok: false; error: 'sin_configuracion' | 'pedido' | 'sin_derecho_o_en_curso' };

// Reenvío: crea el envío lógico nuevo y lo intenta una vez, en el mismo pedido del panel
export async function resendAccess(db: D1Database, config: EmailConfig | null, orderId: string, now?: () => number): Promise<ResendResult> {
  if (!config) return { ok: false, error: 'sin_configuracion' };
  if (!ORDER_ID.test(orderId)) return { ok: false, error: 'pedido' };
  const created = await createResendSend(db, orderId, now?.() ?? Date.now());
  if (!created.created) return { ok: false, error: 'sin_derecho_o_en_curso' };
  const attempt = await attemptSend(db, config, created.id, now ? { now } : {});
  return { ok: true, result: attempt.result };
}

// Revocar: las credenciales anteriores del pedido dejan de valer (misma sentencia que access.ts, que
// además devuelve la versión nueva). Un reenvío posterior manda el enlace de la versión nueva
export async function revokeOrderAccess(db: D1Database, orderId: string) {
  if (!ORDER_ID.test(orderId)) return null;
  const row = await db.prepare('UPDATE orders SET access_version = access_version + 1 WHERE id = ? RETURNING access_version')
    .bind(orderId).first<{ access_version: number }>();
  return row ? Number(row.access_version) : null;
}

// Bloquear o desbloquear un ítem del pedido: solo cambia si el ítem es de ese pedido y no estaba ya así
export async function setItemBlocked(db: D1Database, orderId: string, itemId: string, blocked: boolean) {
  if (!ORDER_ID.test(orderId) || !ITEM_ID.test(itemId)) return false;
  const result = await db.prepare('UPDATE order_items SET blocked = ?3 WHERE id = ?2 AND order_id = ?1 AND blocked <> ?3')
    .bind(orderId, itemId, blocked ? 1 : 0).run();
  return result.meta.changes === 1;
}

// ---------------------------------------------------------------------------------------------------
// E4: restitución por contracargo resuelto a favor
// ---------------------------------------------------------------------------------------------------

export const REASON_MIN = 10;
export const REASON_MAX = 500;
export const EVIDENCE_MAX = 200;

export type RestitutionResult =
  | { ok: true; orderStatus: string }
  | { ok: false; error: 'datos' | 'sin_configuracion' | 'no_aplica' | 'pago_inexistente' | 'otro_pedido' | 'ya_no_contracargo' | 'rechazada_por_la_base'; status?: string };

// Disponible solo para un pago válido de este pedido, en charged_back y sin restitución vigente
export const canRestitute = (payment: { valid: number; status: string; chargeback_restitution_event_id: string | null }) =>
  Number(payment.valid) === 1 && payment.status === 'charged_back' && payment.chargeback_restitution_event_id === null;

export async function restituteChargeback(db: D1Database, config: MercadoPagoConfig | null,
  input: { orderId: string; paymentId: string; actor: string; reason: string; evidence: string }): Promise<RestitutionResult> {
  const reason = input.reason.trim();
  const evidence = input.evidence.trim();
  if (!ORDER_ID.test(input.orderId) || !PAYMENT_ID.test(input.paymentId) || !input.actor.trim()
    || reason.length < REASON_MIN || reason.length > REASON_MAX || !evidence || evidence.length > EVIDENCE_MAX) return { ok: false, error: 'datos' };
  if (!config) return { ok: false, error: 'sin_configuracion' };
  const stored = await db.prepare(`SELECT valid, status, chargeback_restitution_event_id FROM payments WHERE payment_id = ? AND order_id = ?`)
    .bind(input.paymentId, input.orderId).first<any>();
  if (!stored || !canRestitute(stored)) return { ok: false, error: 'no_aplica' };

  // 1. Antes de aplicarla, el panel vuelve a consultar el pago y lo guarda como cualquier confirmación
  const payment = await getPayment(config, input.paymentId);
  if (!payment) return { ok: false, error: 'pago_inexistente' };
  if (payment.externalReference !== input.orderId) return { ok: false, error: 'otro_pedido' };
  await applyPayment(db, config, payment, 'panel');
  // Si ya no está en contracargo, la acción se cancela: el pago quedó actualizado normalmente
  if (payment.status !== 'charged_back') return { ok: false, error: 'ya_no_contracargo', status: payment.status };

  // 2. Un solo batch: el evento (solo si el pago sigue válido, en charged_back con el mismo detalle y sin
  // restitución), el puntero del pago y el estado del pedido recalculado. Los disparadores de 0005
  // rechazan cualquier puntero que no cumpla todo eso
  const event = randomHex(16);
  try {
    const results = await db.batch<any>([
      db.prepare(`INSERT INTO payment_events (id, order_id, mp_payment_id, status, status_detail, amount_cents, refunded_cents,
          currency, external_reference, source, kind, actor, reason, evidence_ref)
        SELECT ?1, p.order_id, p.payment_id, p.status, p.status_detail, p.amount_cents, p.refunded_cents, p.currency, p.order_id,
          'panel', 'restitucion_contracargo', ?2, ?3, ?4
        FROM payments p WHERE p.payment_id = ?5 AND p.order_id = ?6 AND p.valid = 1 AND p.status = 'charged_back'
          AND p.status_detail IS ?7 AND p.chargeback_restitution_event_id IS NULL`)
        .bind(event, input.actor.trim(), reason, evidence, input.paymentId, input.orderId, payment.statusDetail),
      db.prepare(`UPDATE payments SET chargeback_restitution_event_id = ?1, chargeback_restitution_detail = status_detail, updated_at = datetime('now')
        WHERE payment_id = ?2 AND EXISTS (SELECT 1 FROM payment_events WHERE id = ?1)`).bind(event, input.paymentId),
      db.prepare(`UPDATE orders SET status = n.status,
          paid_at = CASE WHEN n.status = 'paid' THEN COALESCE(orders.paid_at, datetime('now')) ELSE orders.paid_at END,
          updated_at = datetime('now')
        FROM (SELECT ${ORDER_STATUS_SQL} AS status FROM orders WHERE orders.id = ?1) AS n
        WHERE orders.id = ?1 AND orders.status IS NOT n.status`).bind(input.orderId),
      db.prepare('SELECT status FROM orders WHERE id = ?1').bind(input.orderId),
    ]);
    if ((results[0].meta?.changes ?? 0) !== 1) return { ok: false, error: 'no_aplica' };
    return { ok: true, orderStatus: results[3].results?.[0]?.status };
  } catch {
    return { ok: false, error: 'rechazada_por_la_base' };
  }
}
