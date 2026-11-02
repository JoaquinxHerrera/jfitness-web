-- Archivar oculta un producto sin eliminarlo: conserva sus versiones de PDF y el historial de pedidos.
ALTER TABLE products ADD COLUMN archived_at TEXT;
