// Pedido pendiente: se registra al tocar "Ir a pagar", antes del pago (pasos 11 y 12 de la etapa 4).
//
// Sin duplicados: cada carrito que se muestra lleva una clave al azar, y el número de pedido se deriva
// de esa clave. Un doble clic o un reenvío del formulario llegan con la misma clave, así que apuntan
// al mismo pedido y la base solo acepta el primero, aunque lleguen a la vez.
//
// Todo o nada: el pedido y sus ítems van en un solo batch de D1, que es una transacción. Si falla
// cualquier sentencia no queda guardado nada. Cada ítem además solo se guarda si el pedido es el de
// este envío (mismo código de acceso): uno que llega segundo no le agrega ítems al primero.
import type { Product } from './db';
import { priceCents, totalCents } from './cart';

export const CHECKOUT_KEY = /^[0-9a-f]{32}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL = 254;

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const randomHex = (size: number) => hex(crypto.getRandomValues(new Uint8Array(size)));
const sha256 = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

export const newCheckoutKey = () => randomHex(16);
export const orderIdFor = async (key: string) => (await sha256(`pedido:${key}`)).slice(0, 32);

export function normalizeEmail(value: string) {
  const email = value.trim().toLowerCase();
  return email.length <= MAX_EMAIL && EMAIL.test(email) ? email : null;
}

export async function orderExists(db: D1Database, id: string) {
  return Boolean(await db.prepare('SELECT 1 FROM orders WHERE id = ?').bind(id).first());
}

// Devuelve 'created' si este envío registró el pedido, o 'duplicate' si otro con la misma clave ya lo había hecho
export async function createPendingOrder(db: D1Database, { id, email, products }: { id: string; email: string; products: Product[] }) {
  const currency = products[0].currency;
  if (products.some((product) => product.currency !== currency)) throw new Error('El carrito mezcla monedas');
  // El código de acceso se entrega en la etapa 5; acá solo se guarda su hash
  const accessHash = await sha256(randomHex(32));
  const statements = [
    db.prepare(`INSERT INTO orders (id, buyer_email, status, total_cents, currency, access_token_hash) VALUES (?, ?, 'pending', ?, ?, ?) ON CONFLICT (id) DO NOTHING`)
      .bind(id, email, totalCents(products), currency, accessHash),
    ...products.map((product) =>
      db.prepare(`INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND access_token_hash = ?)`)
        .bind(randomHex(16), id, product.id, product.name, priceCents(product), id, accessHash)),
  ];
  const [order] = await db.batch(statements);
  return order.meta.changes === 1 ? 'created' : 'duplicate';
}
