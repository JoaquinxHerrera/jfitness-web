-- Códigos de descuento. Solo agrega: nada existente cambia ni se reconstruye.
--
-- 1. Códigos: porcentaje sobre el precio de cada producto (el que se cobra ese día, con la promo si hay
--    una). Se crean y se desactivan desde el panel; nunca se borran, así los pedidos que los usaron
--    siguen apuntando a uno que existe. Sin vencimiento ni límite de usos.
CREATE TABLE discount_codes (
  code TEXT PRIMARY KEY CHECK (length(code) BETWEEN 3 AND 20 AND code NOT GLOB '*[^A-Z0-9]*'),
  percent INTEGER NOT NULL CHECK (percent BETWEEN 1 AND 90),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. Qué código usó cada pedido y con qué porcentaje (NULL: sin código). Los precios de order_items ya
--    son los rebajados: esto es para saber de dónde viene cada venta
ALTER TABLE orders ADD COLUMN discount_code TEXT;
ALTER TABLE orders ADD COLUMN discount_percent INTEGER CHECK (discount_percent IS NULL OR discount_percent BETWEEN 1 AND 90);
CREATE INDEX orders_discount_code ON orders (discount_code) WHERE discount_code IS NOT NULL;

-- 3. Primer código: RECETAS, 10% en todos los productos
INSERT INTO discount_codes (code, percent) VALUES ('RECETAS', 10);
