// Pedido pendiente: se registra al tocar "Ir a pagar", antes de pasar a Mercado Pago (paso 11). Se
// marca como pagado o rechazado recién en el paso 12, con la confirmación de Mercado Pago.
//
// Sin duplicados: cada carrito que se muestra lleva una clave al azar, y el número de pedido se deriva
// de esa clave. Un doble clic o un reenvío del formulario llegan con la misma clave, así que apuntan
// al mismo pedido y la base solo acepta el primero, aunque lleguen a la vez.
//
// Todo o nada: el pedido y sus ítems van en un solo batch de D1, que es una transacción. Si falla
// cualquier sentencia no queda guardado nada. Cada ítem además solo se guarda si el pedido es el de
// este envío (mismo código de acceso): uno que llega segundo no le agrega ítems al primero.
import type { Product } from './db';
import { priceCents } from './cart';
import { discountCents, type Discount } from './discounts';

export const CHECKOUT_KEY = /^[0-9a-f]{32}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL = 254;

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const randomHex = (size: number) => hex(crypto.getRandomValues(new Uint8Array(size)));
const sha256 = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

export const newCheckoutKey = () => randomHex(16);
// Medio de pago: Mercado Pago (ARS) o PayPal (USD, desde el exterior). Cada medio da un pedido distinto
// para la misma clave: elegir el otro medio después nunca reusa un pedido en otra moneda
export type PaymentMethod = 'mercadopago' | 'paypal';
export const orderIdFor = async (key: string, method: PaymentMethod = 'mercadopago') =>
  (await sha256(method === 'paypal' ? `pedido:${key}:paypal` : `pedido:${key}`)).slice(0, 32);
// Los pedidos y pagos de PayPal quedan fuera del Cron, que solo reconcilia Mercado Pago (migración 0011)
export const OUTSIDE_CRON = '9999-12-31T00:00:00.000Z';
// Precio en centavos según el medio: PayPal cobra el precio fijo en USD del producto
// Con un código de descuento (src/lib/discounts.ts), rebajado producto por producto
export const methodPriceCents = (product: Product, method: PaymentMethod, discount: Discount | null = null) => {
  const cents = method === 'paypal' ? Math.round(product.priceUsd! * 100) : priceCents(product);
  return discount ? discountCents(cents, discount.percent) : cents;
};
// PayPal solo si todos los productos tienen precio en USD
export const paypalEligible = (products: Product[]) => products.length > 0 && products.every((product) => product.priceUsd !== null && product.priceUsd > 0);

export function normalizeEmail(value: string) {
  const email = value.trim().toLowerCase();
  return email.length <= MAX_EMAIL && EMAIL.test(email) ? email : null;
}

export async function orderExists(db: D1Database, id: string) {
  return Boolean(await db.prepare('SELECT 1 FROM orders WHERE id = ?').bind(id).first());
}

// Devuelve 'created' si este envío registró el pedido, o 'duplicate' si otro con la misma clave ya lo había hecho
// discount: código vigente, ya buscado en la base. Los ítems guardan el precio rebajado y el pedido, qué
// código y qué porcentaje se usaron
export async function createPendingOrder(db: D1Database, { id, email, products, method = 'mercadopago', discount = null }: { id: string; email: string; products: Product[]; method?: PaymentMethod; discount?: Discount | null }) {
  const currency = method === 'paypal' ? 'USD' : products[0].currency;
  if (method === 'paypal' && !paypalEligible(products)) throw new Error('Un producto no tiene precio en USD');
  if (method !== 'paypal' && products.some((product) => product.currency !== currency)) throw new Error('El carrito mezcla monedas');
  const total = products.reduce((sum, product) => sum + methodPriceCents(product, method, discount), 0);
  // El código de acceso se entrega en la etapa 5; acá solo se guarda su hash
  const accessHash = await sha256(randomHex(32));
  const statements = [
    // El intento de pago vence a las 24 horas (también la preferencia de Mercado Pago)
    db.prepare(`INSERT INTO orders (id, buyer_email, status, total_cents, currency, access_token_hash, checkout_expires_at, next_check_at, discount_code, discount_percent) VALUES (?, ?, 'pending', ?, ?, ?, datetime('now', '+1 day'), ?, ?, ?) ON CONFLICT (id) DO NOTHING`)
      .bind(id, email, total, currency, accessHash, method === 'paypal' ? OUTSIDE_CRON : null, discount?.code ?? null, discount?.percent ?? null),
    ...products.map((product) =>
      db.prepare(`INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND access_token_hash = ?)`)
        .bind(randomHex(16), id, product.id, product.name, methodPriceCents(product, method, discount), id, accessHash)),
  ];
  const [order] = await db.batch(statements);
  return order.meta.changes === 1 ? 'created' : 'duplicate';
}

// Lo que necesita la preferencia de pago, leído del pedido guardado: lo que se cobra es exactamente
// lo que quedó registrado, aunque después cambie el carrito o el precio del producto
export interface CheckoutOrder {
  id: string;
  buyer_email: string;
  status: string;
  currency: string;
  mp_preference_id: string | null;
  mp_checkout_url: string | null;
  paypal_order_id: string | null;
  total_cents: number;
  checkout_expires_at: string;
  expired: number;
  items: { product_id: string; product_name: string; unit_price_cents: number }[];
}

export async function loadCheckout(db: D1Database, id: string): Promise<CheckoutOrder | null> {
  const [orders, items] = await db.batch<any>([
    db.prepare(`SELECT id, buyer_email, status, currency, total_cents, mp_preference_id, mp_checkout_url, paypal_order_id, checkout_expires_at,
      checkout_expires_at <= datetime('now') AS expired FROM orders WHERE id = ?`).bind(id),
    db.prepare('SELECT product_id, product_name, unit_price_cents FROM order_items WHERE order_id = ? ORDER BY rowid').bind(id),
  ]);
  const order = orders.results[0];
  return order ? { ...order, items: items.results } : null;
}

// Guarda la preferencia solo si el pedido todavía no tiene una. Si dos envíos crearon una a la vez,
// queda la primera y los dos usan esa. Devuelve la dirección de pago guardada
export async function savePreference(db: D1Database, id: string, preference: { id: string; url: string }) {
  await db.prepare(`UPDATE orders SET mp_preference_id = ?, mp_checkout_url = ?, updated_at = datetime('now')
    WHERE id = ? AND status = 'pending' AND mp_preference_id IS NULL AND paypal_order_id IS NULL`).bind(preference.id, preference.url, id).run();
  const saved = await db.prepare('SELECT mp_checkout_url FROM orders WHERE id = ?').bind(id).first<string>('mp_checkout_url');
  if (!saved) throw new Error('El pedido no guardó la preferencia');
  return saved;
}

// Guarda la orden de PayPal solo si el pedido todavía no tiene una (y nunca en un pedido de Mercado
// Pago). Si dos envíos crearon una a la vez, queda la primera. Devuelve la orden guardada
export async function savePaypalOrder(db: D1Database, id: string, paypalOrderId: string) {
  await db.prepare(`UPDATE orders SET paypal_order_id = ?, updated_at = datetime('now')
    WHERE id = ? AND status = 'pending' AND paypal_order_id IS NULL AND mp_preference_id IS NULL`).bind(paypalOrderId, id).run();
  const saved = await db.prepare('SELECT paypal_order_id FROM orders WHERE id = ?').bind(id).first<string>('paypal_order_id');
  if (!saved) throw new Error('El pedido no guardó la orden de PayPal');
  return saved;
}
