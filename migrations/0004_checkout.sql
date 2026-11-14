-- Paso 11 (Checkout Pro): dirección de pago de Mercado Pago y vencimiento del intento de pago.
-- mp_checkout_url: un reenvío de "Ir a pagar" vuelve a la misma preferencia sin pedir otra.
-- checkout_expires_at: 24 horas desde que se registra el pedido; es también el vencimiento de la
-- preferencia. Un pedido pendiente con este plazo vencido es un pedido abandonado (etapa 6):
--   SELECT * FROM orders WHERE status = 'pending' AND checkout_expires_at < datetime('now');
ALTER TABLE orders ADD COLUMN mp_checkout_url TEXT;
ALTER TABLE orders ADD COLUMN checkout_expires_at TEXT;
CREATE INDEX orders_pending_expiry ON orders (status, checkout_expires_at);
