-- Esquema inicial de la tienda. Importes en centavos para evitar errores de redondeo.

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  price_cents INTEGER CHECK (price_cents IS NULL OR price_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'ARS',
  category_id TEXT NOT NULL REFERENCES categories (id),
  image TEXT,
  featured INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'unpublished')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX products_status ON products (status);

-- Cada reemplazo de PDF agrega una versión. La entrega siempre usa la marcada como actual.
CREATE TABLE product_files (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products (id),
  version INTEGER NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  is_current INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (product_id, version)
);
CREATE UNIQUE INDEX product_files_current ON product_files (product_id) WHERE is_current = 1;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  buyer_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'rejected', 'refunded', 'cancelled')),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'ARS',
  mp_preference_id TEXT,
  mp_payment_id TEXT UNIQUE,
  access_token_hash TEXT NOT NULL UNIQUE,
  email_status TEXT NOT NULL DEFAULT 'none' CHECK (email_status IN ('none', 'sent', 'failed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX orders_status ON orders (status, created_at);
CREATE INDEX orders_email ON orders (buyer_email);

-- Nombre y precio se copian para que el historial no cambie si se edita el producto.
CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders (id),
  product_id TEXT NOT NULL REFERENCES products (id),
  product_name TEXT NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  download_count INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0,
  last_download_at TEXT,
  UNIQUE (order_id, product_id)
);

-- Registro de avisos de Mercado Pago: evita procesar dos veces el mismo evento.
CREATE TABLE payment_events (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders (id),
  mp_payment_id TEXT,
  status TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Contenido editable de las páginas, guardado como documentos JSON.
CREATE TABLE content (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (json_valid(value)),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
