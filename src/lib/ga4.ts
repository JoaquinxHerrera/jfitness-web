// Evento purchase de Google Analytics 4 desde el servidor (Measurement Protocol).
// - Sale una sola vez por pedido: solo quien hizo pasar el pedido a "pagado" (applyPayment devuelve
//   paidNow), sea el aviso de Mercado Pago o el regreso a /compra. El navegador ya no lo manda.
// - Lleva un identificador corto del pedido (el mismo transaction_id que usaba la página), el importe y
//   los productos. Nunca el email, el número de pago ni la IP del comprador.
// - Si el comprador vuelve a /compra con las cookies de analítica aceptadas, se usa su identificador
//   de Google Analytics (_ga) para que la compra quede en su visita. Si no, uno derivado del pedido.
// - La clave GA4_API_SECRET va solo en los secretos de Wrangler. Sin ella no se manda nada. Un error
//   nunca afecta el pago: se registra solo el motivo, sin la dirección (lleva la clave).
export const GA4_MEASUREMENT_ID = 'G-3CVWN55N2G';
const COLLECT_URL = 'https://www.google-analytics.com/mp/collect';

export interface PurchaseOrder {
  id: string;
  totalCents: number;
  currency: string;
  // Código de descuento del pedido (parámetro coupon de GA4), o null
  coupon?: string | null;
  items: { productId: string; productName: string; unitPriceCents: number }[];
}

export interface GaVisitor {
  clientId: string;
  sessionId?: string;
}

export const transactionId = (orderId: string) => orderId.slice(0, 16);

// Identificador de Google Analytics del navegador, de las cookies _ga y _ga_<ID> (solo existen si la
// persona aceptó las cookies de analítica)
export function gaVisitor(gaCookie: string | undefined, sessionCookie: string | undefined): GaVisitor | null {
  const client = /^GA\d\.\d+\.(\d+\.\d+)$/.exec(gaCookie ?? '');
  if (!client) return null;
  const session = /^GS1\.\d+\.(\d+)\./.exec(sessionCookie ?? '') ?? /^GS2\.\d+\.s(\d+)/.exec(sessionCookie ?? '');
  return { clientId: client[1], sessionId: session?.[1] };
}

// Sin navegador conocido: un identificador estable derivado del pedido (no identifica a la persona)
const orderClientId = (orderId: string) => `${parseInt(orderId.slice(0, 8), 16)}.${parseInt(orderId.slice(8, 16), 16)}`;

export function purchasePayload(order: PurchaseOrder, visitor: GaVisitor | null) {
  const params: Record<string, unknown> = {
    transaction_id: transactionId(order.id),
    value: order.totalCents / 100,
    currency: order.currency,
    items: order.items.map((item) => ({ item_id: item.productId, item_name: item.productName, price: item.unitPriceCents / 100, quantity: 1 })),
    engagement_time_msec: 1,
  };
  if (order.coupon) params.coupon = order.coupon;
  if (visitor?.sessionId) params.session_id = visitor.sessionId;
  return { client_id: visitor?.clientId ?? orderClientId(order.id), events: [{ name: 'purchase', params }] };
}

export async function loadPurchaseOrder(db: D1Database, orderId: string): Promise<PurchaseOrder | null> {
  const order = await db.prepare('SELECT total_cents, currency, discount_code FROM orders WHERE id = ?').bind(orderId).first<{ total_cents: number; currency: string; discount_code: string | null }>();
  if (!order) return null;
  const { results } = await db.prepare('SELECT product_id, product_name, unit_price_cents FROM order_items WHERE order_id = ? ORDER BY product_name')
    .bind(orderId).all<{ product_id: string; product_name: string; unit_price_cents: number }>();
  return {
    id: orderId,
    totalCents: order.total_cents,
    currency: order.currency,
    coupon: order.discount_code,
    items: results.map((item) => ({ productId: item.product_id, productName: item.product_name, unitPriceCents: item.unit_price_cents })),
  };
}

export async function sendPurchase(db: D1Database, apiSecret: string | undefined, orderId: string, visitor: GaVisitor | null = null): Promise<void> {
  if (!apiSecret) return;
  try {
    const order = await loadPurchaseOrder(db, orderId);
    if (!order) return;
    const url = `${COLLECT_URL}?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${encodeURIComponent(apiSecret)}`;
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(purchasePayload(order, visitor)) });
    if (!response.ok) console.error('Google Analytics no recibió la compra:', response.status);
  } catch (failure) {
    console.error('No se pudo mandar la compra a Google Analytics:', failure instanceof Error ? failure.name : 'error');
  }
}
