-- PayPal Checkout (pago desde el exterior, en USD). Solo agrega: nada existente cambia ni se reconstruye.
--
-- 1. Precio fijo en USD por producto (centavos). Sin precio en USD, el producto no se paga con PayPal.
--    Los precios se cargan aparte, con respaldo y verificación (no en esta migración).
ALTER TABLE products ADD COLUMN price_usd_cents INTEGER CHECK (price_usd_cents IS NULL OR price_usd_cents > 0);

-- 2. Orden de PayPal del pedido: una sola por pedido y nunca la misma en dos pedidos. Un pedido con
--    paypal_order_id es de PayPal; sin ella, de Mercado Pago. Los pagos de PayPal se guardan en payments
--    como "paypal:<captura>", así nunca chocan con los números de Mercado Pago (solo dígitos).
--    Los pedidos y pagos de PayPal se agendan en next_check_at = '9999-12-31T00:00:00.000Z': el Cron
--    (reconciliación de Mercado Pago, en el Worker del panel) nunca los toma.
ALTER TABLE orders ADD COLUMN paypal_order_id TEXT;
CREATE UNIQUE INDEX orders_paypal_order ON orders (paypal_order_id) WHERE paypal_order_id IS NOT NULL;

-- 3. Avisos (webhooks) de PayPal recibidos con firma verificada: uno por evento. Un evento repetido no se
--    vuelve a procesar. El cuerpo no se guarda: la confirmación siempre consulta a PayPal
CREATE TABLE paypal_webhook_events (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  event_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  processed_at TEXT
);
