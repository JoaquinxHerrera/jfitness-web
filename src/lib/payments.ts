// Confirmación de pagos (MVP, sección 3): una sola función para el retorno y, desde la etapa B, para
// el aviso, la bandeja y el Cron.
//
// 1. Se consulta el pago a Mercado Pago (getPayment). Nunca se usan datos del aviso ni de la dirección.
// 2. Solo se guardan pagos de pedidos de la tienda; un pago sin pedido deja una fila mínima en
//    payment_events con order_id NULL, sin datos del pagador.
// 3. Validación: cuenta de la tienda, importe y moneda del pedido. Un pago no válido se guarda igual,
//    con needs_review, y no cuenta para el estado del pedido.
// 4. Todo en un solo batch (atómico): evento si algo cambió, pago (una consulta más vieja nunca pisa
//    una más nueva) y estado del pedido recalculado con los pagos válidos.
//
// needs_review es solo una marca para el panel: el estado del pedido nunca la consulta.
// Con extensión: así también lo cargan las pruebas de Node, sin compilar
import { getPayment, type MercadoPagoConfig, type MercadoPagoPayment } from './mercadopago.ts';
import { paymentNextCheck } from './schedule.ts';

// 'panel': la re-consulta antes de una restitución por contracargo (etapa E4); la base ya lo admite (0005)
export type PaymentSource = 'retorno' | 'aviso' | 'busqueda' | 'reverificacion' | 'panel';

export type Confirmation =
  | { kind: 'no_existe' }
  | { kind: 'sin_pedido'; paymentStatus: string }
  // paidNow: esta confirmación hizo pasar el pedido a "pagado" (pasa una sola vez, aunque el pago se
  // confirme varias veces). Lo usa la analítica para mandar la compra una sola vez (src/lib/ga4.ts)
  | { kind: 'pedido'; orderId: string; orderStatus: string; paymentStatus: string; valid: boolean; paidNow: boolean };

const randomHex = (size: number) => [...crypto.getRandomValues(new Uint8Array(size))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

// Un pago cuenta para el acceso si es válido y está aprobado (aunque tenga una devolución parcial), o
// si es un contracargo con una restitución aplicable: registrada para el mismo detalle (sección 8)
// Exportada: la descarga (etapa C) exige además un pago vigente, con esta misma definición
export const VIGENTE = (alias: string) => `(${alias}.valid = 1 AND (${alias}.status = 'approved' OR (${alias}.status = 'charged_back'
  AND ${alias}.chargeback_restitution_event_id IS NOT NULL AND ${alias}.status_detail IS ${alias}.chargeback_restitution_detail)))`;

// Estado del pedido calculado solo con sus pagos válidos, en el orden de la sección 3
export const ORDER_STATUS_SQL = `CASE
  WHEN EXISTS (SELECT 1 FROM payments p WHERE p.order_id = orders.id AND ${VIGENTE('p')}) THEN 'paid'
  WHEN EXISTS (SELECT 1 FROM payments p WHERE p.order_id = orders.id AND p.valid = 1 AND p.status = 'in_mediation') THEN 'disputed'
  WHEN EXISTS (SELECT 1 FROM payments p WHERE p.order_id = orders.id AND p.valid = 1 AND p.status = 'charged_back') THEN 'charged_back'
  WHEN EXISTS (SELECT 1 FROM payments p WHERE p.order_id = orders.id AND p.valid = 1 AND p.status = 'refunded') THEN 'refunded'
  ELSE 'pending' END`;

// Parámetros numerados, compartidos por las sentencias del batch:
// ?1 evento del pago  ?2 número de pago  ?3 estado  ?4 detalle  ?5 importe  ?6 devuelto  ?7 moneda
// ?8 referencia (pedido)  ?9 origen  ?10 última actualización en MP  ?11 fecha de aprobación
// ?12 cuenta de la tienda (1 o 0)  ?13 evento sin pedido  ?14 próxima reverificación (etapa B)

// Pago sin pedido: fila mínima para investigarlo en Mercado Pago, una por cada estado distinto
const ORPHAN_EVENT = `INSERT INTO payment_events (id, order_id, mp_payment_id, status, status_detail, amount_cents, refunded_cents,
    currency, external_reference, source, kind, reason)
  SELECT ?13, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'sin_pedido', 'el pago no corresponde a un pedido de la tienda'
  WHERE NOT EXISTS (SELECT 1 FROM orders WHERE id = ?8)
    AND NOT EXISTS (SELECT 1 FROM payment_events WHERE kind = 'sin_pedido' AND mp_payment_id = ?2
      AND status IS ?3 AND status_detail IS ?4 AND refunded_cents IS ?6)`;

// Evento solo si el pago es nuevo o cambió, y nunca con una consulta más vieja que la guardada
const PAYMENT_EVENT = `INSERT INTO payment_events (id, order_id, mp_payment_id, status, status_detail, amount_cents, refunded_cents,
    currency, external_reference, source, kind)
  SELECT ?1, o.id, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pago' FROM orders o
  WHERE o.id = ?8 AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.payment_id = ?2
    AND (p.mp_updated_at > ?10 OR (p.status IS ?3 AND p.status_detail IS ?4 AND p.refunded_cents = ?6)))`;

// Validación y motivo de revisión del pago que llega. "Cobro duplicado": otro pago vigente en el
// mismo pedido. "Posible compra repetida": el mismo email ya tiene otro pedido pagado con un producto
// de este. Ninguno de los dos cambia el acceso
const PAYMENT_UPSERT = `WITH v AS (
    SELECT o.id AS order_id, o.buyer_email,
      NULLIF(replace(trim(CASE WHEN ?12 = 1 THEN '' ELSE 'cuenta ' END
        || CASE WHEN o.total_cents = ?5 THEN '' ELSE 'importe ' END
        || CASE WHEN o.currency = ?7 THEN '' ELSE 'moneda' END), ' ', ', '), '') AS err
    FROM orders o WHERE o.id = ?8
  ), r AS (
    SELECT v.*, CASE
      WHEN v.err IS NOT NULL THEN 'pago no válido: ' || v.err
      WHEN ?3 = 'in_mediation' THEN 'disputa'
      WHEN ?3 = 'charged_back' THEN 'contracargo'
      WHEN ?3 = 'approved' AND ?6 > 0 THEN 'devolución parcial'
      WHEN ?3 = 'approved' AND EXISTS (SELECT 1 FROM payments x WHERE x.order_id = v.order_id AND x.payment_id <> ?2 AND ${VIGENTE('x')})
        THEN 'cobro duplicado'
      WHEN ?3 = 'approved' AND EXISTS (SELECT 1 FROM orders o2 JOIN order_items i2 ON i2.order_id = o2.id
          JOIN order_items i1 ON i1.product_id = i2.product_id AND i1.order_id = v.order_id
          WHERE o2.buyer_email = v.buyer_email AND o2.id <> v.order_id AND o2.status = 'paid')
        THEN 'posible compra repetida'
    END AS reason FROM v
  )
  INSERT INTO payments (payment_id, order_id, status, status_detail, amount_cents, refunded_cents, currency, valid, validation_error,
    needs_review, review_reason, date_approved, mp_updated_at, next_check_at)
  SELECT ?2, r.order_id, ?3, ?4, ?5, ?6, ?7, r.err IS NULL, r.err, r.reason IS NOT NULL, r.reason, ?11, ?10, ?14 FROM r WHERE true
  ON CONFLICT (payment_id) DO UPDATE SET
    status = excluded.status,
    status_detail = excluded.status_detail,
    refunded_cents = excluded.refunded_cents,
    valid = excluded.valid,
    validation_error = excluded.validation_error,
    -- La marca se agrega cuando el pago cambia; nunca se quita sola
    needs_review = CASE WHEN ${changed()} AND (excluded.needs_review = 1 OR ${chargebackDetailChanged()}) THEN 1 ELSE payments.needs_review END,
    review_reason = CASE
      WHEN ${chargebackDetailChanged()} THEN 'contracargo con resolución por confirmar'
      WHEN ${changed()} AND excluded.review_reason IS NOT NULL THEN excluded.review_reason
      ELSE payments.review_reason END,
    -- Una restitución aplica solo al estado y detalle para los que se registró: cualquier cambio la quita
    chargeback_restitution_event_id = CASE WHEN ${changed(false)} THEN NULL ELSE payments.chargeback_restitution_event_id END,
    chargeback_restitution_detail = CASE WHEN ${changed(false)} THEN NULL ELSE payments.chargeback_restitution_detail END,
    date_approved = COALESCE(excluded.date_approved, payments.date_approved),
    mp_updated_at = excluded.mp_updated_at,
    next_check_at = excluded.next_check_at,
    updated_at = datetime('now')
  WHERE excluded.mp_updated_at >= payments.mp_updated_at`;

function changed(withRefund = true) {
  return `(payments.status IS NOT excluded.status OR payments.status_detail IS NOT excluded.status_detail${withRefund ? ' OR payments.refunded_cents <> excluded.refunded_cents' : ''})`;
}
function chargebackDetailChanged() {
  return `(payments.status = 'charged_back' AND excluded.status = 'charged_back' AND payments.status_detail IS NOT excluded.status_detail)`;
}

const ORDER_UPDATE = `UPDATE orders SET status = n.status,
    paid_at = CASE WHEN n.status = 'paid' THEN COALESCE(orders.paid_at, datetime('now')) ELSE orders.paid_at END,
    updated_at = datetime('now')
  FROM (SELECT ${ORDER_STATUS_SQL} AS status FROM orders WHERE orders.id = ?8) AS n
  WHERE orders.id = ?8 AND orders.status IS NOT n.status`;

const RESULT = `SELECT o.status AS order_status, p.status AS payment_status, p.valid
  FROM orders o LEFT JOIN payments p ON p.payment_id = ?2 WHERE o.id = ?8`;

// Pago ya consultado al proveedor, en el formato de la base. Mercado Pago y PayPal (paypal-payments.ts)
// guardan con la misma lógica: mismos estados, misma validación y el mismo cálculo del pedido
export interface PaymentRecord {
  id: string;
  status: string;
  statusDetail: string | null;
  amountCents: number;
  refundedCents: number;
  currency: string;
  externalReference: string | null;
  updatedAt: string;
  dateApproved: string | null;
  // 1 si el pago es de la cuenta de la tienda
  account: 0 | 1;
  // Próxima reverificación del Cron (los de PayPal, fuera del Cron)
  nextCheck: string | null;
}

// Guarda un pago ya consultado. Un solo batch: si algo falla, no queda nada a medias.
// extra: sentencias de quien llama (la bandeja o el Cron) que tienen que quedar en el mismo batch
export async function savePayment(db: D1Database, record: PaymentRecord, source: PaymentSource,
  extra: D1PreparedStatement[] = []): Promise<Confirmation> {
  const params = [
    randomHex(16), record.id, record.status, record.statusDetail, record.amountCents, record.refundedCents, record.currency,
    record.externalReference, source, record.updatedAt, record.dateApproved, record.account, randomHex(16), record.nextCheck,
  ];
  // Cada sentencia recibe los parámetros hasta el número más alto que usa
  const statement = (query: string) => db.prepare(query).bind(...params.slice(0, Math.max(...[...query.matchAll(/\?(\d+)/g)].map((match) => Number(match[1])))));
  const results = await db.batch<any>([
    statement(ORPHAN_EVENT),
    statement(PAYMENT_EVENT),
    statement(PAYMENT_UPSERT),
    statement(ORDER_UPDATE),
    statement(RESULT),
    ...extra,
  ]);
  const row = results[4].results?.[0];
  if (!row) return { kind: 'sin_pedido', paymentStatus: record.status };
  const paidNow = (results[3].meta?.changes ?? 0) > 0 && row.order_status === 'paid';
  return { kind: 'pedido', orderId: record.externalReference!, orderStatus: row.order_status, paymentStatus: row.payment_status, valid: row.valid === 1, paidNow };
}

// Guarda un pago ya consultado a Mercado Pago
export async function applyPayment(db: D1Database, config: MercadoPagoConfig, payment: MercadoPagoPayment, source: PaymentSource,
  extra: D1PreparedStatement[] = [], now = Date.now()): Promise<Confirmation> {
  return savePayment(db, {
    id: payment.id,
    status: payment.status,
    statusDetail: payment.statusDetail,
    amountCents: payment.amountCents,
    refundedCents: payment.refundedCents,
    currency: payment.currency,
    externalReference: payment.externalReference,
    updatedAt: payment.updatedAt,
    dateApproved: payment.dateApproved,
    account: payment.collectorId === config.collectorId ? 1 : 0,
    nextCheck: paymentNextCheck(now, payment),
  }, source, extra);
}

// La función única de confirmación: consulta el pago y lo guarda
export async function confirmPayment(db: D1Database, config: MercadoPagoConfig, paymentId: string, source: PaymentSource,
  extra: D1PreparedStatement[] = []): Promise<Confirmation> {
  const payment = await getPayment(config, paymentId);
  if (!payment) return { kind: 'no_existe' };
  return applyPayment(db, config, payment, source, extra);
}
