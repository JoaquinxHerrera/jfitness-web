-- Combos (packs de productos). Solo agrega: nada existente cambia ni se reconstruye.
--
-- 1. Precio de referencia tachado (centavos, ARS), fijo por producto. Lo usan los combos para mostrar
--    la suma de los productos sueltos. Sin él no se muestra nada tachado (salvo durante una promo).
ALTER TABLE products ADD COLUMN compare_at_cents INTEGER CHECK (compare_at_cents IS NULL OR compare_at_cents > 0);

-- 2. Productos que incluye cada combo. El combo se cobra como un solo ítem del pedido; la entrega da
--    el PDF actual de cada producto incluido (src/lib/downloads.ts). Un combo no incluye a otro combo
--    ni a sí mismo (lo controla la carga: los combos se dan de alta con SQL revisado, no desde el panel).
CREATE TABLE bundle_items (
  bundle_id TEXT NOT NULL REFERENCES products (id),
  product_id TEXT NOT NULL REFERENCES products (id),
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bundle_id, product_id),
  CHECK (bundle_id <> product_id)
);
CREATE INDEX bundle_items_product ON bundle_items (product_id);
