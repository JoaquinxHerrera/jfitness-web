// Confirmación de pagos de PayPal: la misma lógica que Mercado Pago (payments.ts, savePayment).
//
// - Un pago se guarda solo con datos consultados a PayPal desde el servidor (GET de la captura, con las
//   credenciales de la tienda). Nunca con datos del navegador ni del cuerpo de un aviso: de un aviso
//   solo se toma qué orden o captura consultar.
// - Se valida como un pago de Mercado Pago: cuenta, importe y moneda iguales a los del pedido. Si algo
//   no coincide, el pago queda no válido y no da acceso.
// - Estados de PayPal → los de la tienda: COMPLETED → approved; PENDING → in_process; DECLINED o
//   FAILED → rejected; REFUNDED → refunded; PARTIALLY_REFUNDED → approved (con detalle); REVERSED
//   (contracargo) → charged_back. Un reintegro o un contracargo quitan el acceso, como con Mercado Pago.
// - Sin duplicados: el pago se guarda como "paypal:<captura>" (ON CONFLICT) y el pedido pasa a pagado
//   una sola vez (paidNow). El mail de acceso y la compra a GA4 cuelgan de eso.
// - Los pagos de PayPal quedan fuera del Cron de Mercado Pago (OUTSIDE_CRON).
import { OUTSIDE_CRON } from './orders';
import { savePayment, type Confirmation, type PaymentSource } from './payments';
import { PAYPAL_ID, PaypalError, captureOrder, getCapture, getOrder, verifyWebhook, type PaypalCapture, type PaypalConfig } from './paypal';

export const PAYPAL_PREFIX = 'paypal:';
export const MAX_WEBHOOK_BODY = 64 * 1024;

const STATUS: Record<string, string> = {
  COMPLETED: 'approved',
  PENDING: 'in_process',
  DECLINED: 'rejected',
  FAILED: 'rejected',
  REFUNDED: 'refunded',
  PARTIALLY_REFUNDED: 'approved',
  REVERSED: 'charged_back',
};

export async function saveCapture(db: D1Database, config: PaypalConfig, capture: PaypalCapture, source: PaymentSource): Promise<Confirmation> {
  const status = STATUS[capture.status] ?? capture.status.toLowerCase();
  const account = !config.merchantId || capture.payeeMerchantId === null || capture.payeeMerchantId === config.merchantId ? 1 : 0;
  return savePayment(db, {
    id: `${PAYPAL_PREFIX}${capture.id}`,
    status,
    statusDetail: capture.status === 'PARTIALLY_REFUNDED' ? 'partially_refunded' : capture.statusReason?.toLowerCase() ?? null,
    amountCents: capture.amountCents,
    refundedCents: capture.status === 'REFUNDED' ? capture.amountCents : 0,
    currency: capture.currency,
    externalReference: capture.reference,
    updatedAt: capture.updatedAt,
    dateApproved: status === 'approved' || status === 'refunded' || status === 'charged_back' ? capture.createdAt : null,
    account: account as 0 | 1,
    nextCheck: OUTSIDE_CRON,
  }, source);
}

// Consulta una captura a PayPal y la guarda
export async function confirmCapture(db: D1Database, config: PaypalConfig, captureId: string, source: PaymentSource): Promise<Confirmation> {
  const capture = await getCapture(config, captureId);
  if (!capture) return { kind: 'no_existe' };
  return saveCapture(db, config, capture, source);
}

export type PaypalResult = Confirmation | { kind: 'sin_aprobar'; status: string } | { kind: 'rechazado' };

// Orden de PayPal de un pedido: si el comprador la aprobó, se captura (idempotente); después se consulta
// y guarda cada captura. Sirve para el regreso del comprador y para el aviso CHECKOUT.ORDER.APPROVED
export async function captureAndConfirm(db: D1Database, config: PaypalConfig, paypalOrderId: string, orderId: string, source: PaymentSource): Promise<PaypalResult> {
  let order = await getOrder(config, paypalOrderId);
  if (!order) return { kind: 'no_existe' };
  // La orden tiene que ser de este pedido: lo que dice la dirección no alcanza
  if (order.reference !== orderId) throw new PaypalError('la orden de PayPal no es de este pedido');
  if (order.status === 'APPROVED') {
    try {
      order = await captureOrder(config, paypalOrderId, orderId);
    } catch (error) {
      // Tarjeta o cuenta rechazada al capturar: no se cobró. El comprador puede reintentar
      if (error instanceof PaypalError && error.issue === 'INSTRUMENT_DECLINED') return { kind: 'rechazado' };
      throw error;
    }
  }
  if (!order.captureIds.length) return { kind: 'sin_aprobar', status: order.status };
  let result: Confirmation = { kind: 'no_existe' };
  for (const id of order.captureIds) {
    const saved = await confirmCapture(db, config, id, source);
    // Se informa la confirmación del pedido; si hay varias, la que lo dejó pagado
    if (saved.kind === 'pedido' && (result.kind !== 'pedido' || saved.paidNow || saved.orderStatus === 'paid')) result = saved;
    else if (result.kind !== 'pedido') result = saved;
  }
  return result;
}

// Pedido de la tienda con esa orden de PayPal (índice único)
export async function orderForPaypal(db: D1Database, paypalOrderId: string) {
  if (!PAYPAL_ID.test(paypalOrderId)) return null;
  return db.prepare('SELECT id FROM orders WHERE paypal_order_id = ?').bind(paypalOrderId).first<string>('id');
}

// Captura a la que se refiere un aviso. En los de reintegro y contracargo el recurso es el reintegro:
// la captura sale de su enlace "up" (/v2/payments/captures/<id>)
function captureOf(type: string, resource: any): string | null {
  if (type === 'PAYMENT.CAPTURE.REFUNDED' || type === 'PAYMENT.CAPTURE.REVERSED') {
    const links: any[] = Array.isArray(resource?.links) ? resource.links : [];
    for (const link of links) {
      const match = typeof link?.href === 'string' ? /\/v2\/payments\/captures\/([A-Z0-9]{10,40})$/.exec(link.href) : null;
      if (link?.rel === 'up' && match) return match[1];
    }
    // Algunos contracargos llegan con la captura como recurso
    return typeof resource?.id === 'string' && PAYPAL_ID.test(resource.id) && resource?.amount && !resource?.links?.some?.((link: any) => link?.rel === 'up') ? resource.id : null;
  }
  return typeof resource?.id === 'string' && PAYPAL_ID.test(resource.id) ? resource.id : null;
}

const CAPTURE_EVENTS = new Set(['PAYMENT.CAPTURE.COMPLETED', 'PAYMENT.CAPTURE.PENDING', 'PAYMENT.CAPTURE.DENIED', 'PAYMENT.CAPTURE.REFUNDED', 'PAYMENT.CAPTURE.REVERSED']);
const EVENT_ID = /^[A-Za-z0-9-]{1,100}$/;

export type AfterPaid = (orderId: string, paidNow: boolean) => void;

// Aviso de PayPal. 200: procesado, repetido o ignorado. 401: firma inválida o aviso con otra forma (no se
// guarda nada). 500: falló al procesar (PayPal lo reintenta)
export async function handlePaypalNotification(db: D1Database, config: PaypalConfig | null, request: Request, afterPaid?: AfterPaid): Promise<number> {
  if (!config?.webhookId) return 401;
  const text = await request.text().catch(() => '');
  if (!text || text.length > MAX_WEBHOOK_BODY) return 401;
  let event: any;
  try { event = JSON.parse(text); } catch { return 401; }
  const id = typeof event?.id === 'string' && EVENT_ID.test(event.id) ? event.id : null;
  const type = typeof event?.event_type === 'string' ? event.event_type : '';
  if (!id || !type) return 401;
  let verified: boolean;
  try {
    verified = await verifyWebhook(config, request.headers, text);
  } catch (failure) {
    console.error('No se pudo verificar el aviso de PayPal:', failure instanceof Error ? failure.message : 'error');
    return 500;
  }
  if (!verified) return 401;

  const resourceId = type === 'CHECKOUT.ORDER.APPROVED' ? (typeof event.resource?.id === 'string' && PAYPAL_ID.test(event.resource.id) ? event.resource.id : null) : captureOf(type, event.resource);
  try {
    await db.prepare('INSERT INTO paypal_webhook_events (id, event_type, resource_id) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING')
      .bind(id, type.slice(0, 100), (resourceId ?? '-').slice(0, 100)).run();
    const seen = await db.prepare('SELECT processed_at FROM paypal_webhook_events WHERE id = ?').bind(id).first<string | null>('processed_at');
    if (seen) return 200; // ya procesado: un aviso repetido no hace nada
  } catch (failure) {
    console.error('No se pudo guardar el aviso de PayPal:', failure instanceof Error ? failure.message : 'error');
    return 500;
  }

  try {
    let result: PaypalResult | null = null;
    if (type === 'CHECKOUT.ORDER.APPROVED' && resourceId) {
      // El comprador aprobó y quizá no volvió a la tienda: se captura desde acá
      const orderId = await orderForPaypal(db, resourceId);
      if (orderId) result = await captureAndConfirm(db, config, resourceId, orderId, 'aviso');
    } else if (CAPTURE_EVENTS.has(type) && resourceId) {
      result = await confirmCapture(db, config, resourceId, 'aviso');
    }
    await db.prepare("UPDATE paypal_webhook_events SET processed_at = datetime('now'), last_error = NULL WHERE id = ?").bind(id).run();
    if (afterPaid && result?.kind === 'pedido' && result.orderStatus === 'paid') {
      try { afterPaid(result.orderId, result.paidNow); } catch (failure) { console.error('Después del pago:', failure instanceof Error ? failure.message : 'error'); }
    }
    return 200;
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : 'error';
    console.error('No se pudo procesar el aviso de PayPal:', message);
    await db.prepare('UPDATE paypal_webhook_events SET attempts = attempts + 1, last_error = ? WHERE id = ?').bind(message.slice(0, 300), id).run().catch(() => {});
    return 500;
  }
}
