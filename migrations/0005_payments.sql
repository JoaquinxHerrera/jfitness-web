-- MVP, etapa A (docs/MVP-TIENDA.md, sección 10): pagos confirmados con Mercado Pago, historial de
-- solo agregado, bandeja de avisos y límite de /mis-compras. Una sola migración: las columnas y tablas
-- de las etapas B a D se crean acá aunque su código llegue después.

PRAGMA defer_foreign_keys = true;

-- 1. orders se reconstruye para cambiar sus CHECK. Estrategia verificada el 14 de noviembre: copia
-- temporal, borrar, crear la tabla con su nombre final, reinsertar y borrar la copia. Nunca renombrar
-- la tabla nueva: en D1 y en SQLite falla al confirmar con claves foráneas diferidas.
CREATE TABLE orders_copia AS SELECT * FROM orders;
DROP TABLE orders;
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  buyer_email TEXT NOT NULL,
  -- Los valores de 0001 se conservan, así ningún dato existente hace fallar la migración
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'rejected', 'refunded', 'cancelled', 'disputed', 'charged_back')),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'ARS',
  mp_preference_id TEXT,
  mp_payment_id TEXT UNIQUE,
  -- Sin uso desde el MVP (la credencial de acceso es un HMAC que no se guarda); se conserva
  access_token_hash TEXT NOT NULL UNIQUE,
  email_status TEXT NOT NULL DEFAULT 'none' CHECK (email_status IN ('none', 'sending', 'sent', 'failed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  mp_checkout_url TEXT,
  checkout_expires_at TEXT,
  -- Acceso (etapa C): incrementarla invalida las credenciales del pedido
  access_version INTEGER NOT NULL DEFAULT 1 CHECK (access_version >= 1),
  -- Reconciliación (etapa B)
  next_check_at TEXT,
  lease_run TEXT,
  search_offset INTEGER NOT NULL DEFAULT 0 CHECK (search_offset >= 0),
  preference_closed_verified_at TEXT,
  -- Email (etapa D)
  email_send_key TEXT,
  email_attempts INTEGER NOT NULL DEFAULT 0 CHECK (email_attempts >= 0),
  email_last_error TEXT,
  email_claimed_at TEXT,
  email_sent_at TEXT,
  CHECK (email_status <> 'sending' OR email_claimed_at IS NOT NULL)
);

-- Si algún pedido tuviera un estado fuera de la lista, este INSERT falla y la migración se detiene entera
INSERT INTO orders (id, buyer_email, status, total_cents, currency, mp_preference_id, mp_payment_id, access_token_hash,
  email_status, created_at, paid_at, updated_at, mp_checkout_url, checkout_expires_at)
SELECT id, buyer_email, status, total_cents, currency, mp_preference_id, mp_payment_id, access_token_hash,
  email_status, created_at, paid_at, updated_at, mp_checkout_url, checkout_expires_at
FROM orders_copia;

DROP TABLE orders_copia;

-- Los índices desaparecen con la tabla vieja: se recrean
CREATE INDEX orders_status ON orders (status, created_at);
CREATE INDEX orders_email ON orders (buyer_email);
CREATE INDEX orders_pending_expiry ON orders (status, checkout_expires_at);
CREATE INDEX orders_next_check ON orders (next_check_at) WHERE next_check_at IS NOT NULL;

-- 2. payment_events: se conserva y solo se agregan columnas. Es el historial: solo admite agregar.
ALTER TABLE payment_events ADD COLUMN source TEXT
  CHECK (source IS NULL OR source IN ('aviso', 'busqueda', 'retorno', 'reverificacion', 'panel'));
ALTER TABLE payment_events ADD COLUMN kind TEXT
  CHECK (kind IS NULL OR kind IN ('pago', 'sin_pedido', 'restitucion_contracargo'));
ALTER TABLE payment_events ADD COLUMN status_detail TEXT;
ALTER TABLE payment_events ADD COLUMN amount_cents INTEGER;
ALTER TABLE payment_events ADD COLUMN refunded_cents INTEGER;
ALTER TABLE payment_events ADD COLUMN currency TEXT;
ALTER TABLE payment_events ADD COLUMN external_reference TEXT;
ALTER TABLE payment_events ADD COLUMN actor TEXT;
ALTER TABLE payment_events ADD COLUMN reason TEXT;
ALTER TABLE payment_events ADD COLUMN evidence_ref TEXT;

CREATE INDEX payment_events_pago ON payment_events (mp_payment_id, received_at);
CREATE INDEX payment_events_pedido ON payment_events (order_id, received_at);

CREATE TRIGGER payment_events_sin_update BEFORE UPDATE ON payment_events
BEGIN SELECT RAISE(ABORT, 'payment_events: solo agregado'); END;
CREATE TRIGGER payment_events_sin_delete BEFORE DELETE ON payment_events
BEGIN SELECT RAISE(ABORT, 'payment_events: solo agregado'); END;

-- Un pago sin pedido nunca lleva '' como pedido; la restitución exige responsable, motivo y evidencia.
-- En SQLite un CHECK o una condición que da NULL pasa: por eso COALESCE
CREATE TRIGGER payment_events_reglas BEFORE INSERT ON payment_events
BEGIN
  SELECT RAISE(ABORT, 'payment_events: pedido vacio') WHERE NEW.order_id = '';
  SELECT RAISE(ABORT, 'payment_events: restitucion sin responsable, motivo o evidencia')
  WHERE NEW.kind = 'restitucion_contracargo' AND (
    COALESCE(length(trim(NEW.actor)), 0) = 0
    OR COALESCE(length(trim(NEW.reason)), 0) NOT BETWEEN 10 AND 500
    OR COALESCE(length(trim(NEW.evidence_ref)), 0) = 0
    OR NEW.order_id IS NULL);
END;

-- 3. payments: solo pagos de pedidos de la tienda, con su último estado consultado a Mercado Pago
CREATE TABLE payments (
  payment_id TEXT PRIMARY KEY CHECK (length(payment_id) > 0),
  order_id TEXT NOT NULL REFERENCES orders (id),
  status TEXT NOT NULL CHECK (length(status) > 0),
  status_detail TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  currency TEXT NOT NULL,
  valid INTEGER NOT NULL CHECK (valid IN (0, 1)),
  validation_error TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0, 1)),
  review_reason TEXT,
  date_approved TEXT,
  mp_updated_at TEXT NOT NULL,
  next_check_at TEXT,
  lease_run TEXT,
  chargeback_restitution_event_id TEXT REFERENCES payment_events (id),
  chargeback_restitution_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((valid = 1 AND validation_error IS NULL) OR (valid = 0 AND COALESCE(length(validation_error), 0) > 0)),
  CHECK (needs_review = 0 OR COALESCE(length(review_reason), 0) > 0),
  CHECK ((chargeback_restitution_event_id IS NULL) = (chargeback_restitution_detail IS NULL))
);
CREATE INDEX payments_order ON payments (order_id);
CREATE INDEX payments_next_check ON payments (next_check_at) WHERE next_check_at IS NOT NULL;

-- Una restitución solo vale si apunta a un evento restitucion_contracargo de este mismo pago y pedido,
-- registrado con charged_back y el mismo detalle, y el pago es válido y sigue en ese estado y detalle.
-- Así ninguna escritura puede dar acceso a un contracargo sin una restitución documentada
CREATE TRIGGER payments_restitucion_insert BEFORE INSERT ON payments
WHEN NEW.chargeback_restitution_event_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'payments: restitucion no valida')
  WHERE NEW.valid IS NOT 1 OR NEW.status IS NOT 'charged_back' OR NEW.status_detail IS NOT NEW.chargeback_restitution_detail
    OR NOT EXISTS (SELECT 1 FROM payment_events e WHERE e.id = NEW.chargeback_restitution_event_id
      AND e.kind = 'restitucion_contracargo' AND e.mp_payment_id = NEW.payment_id AND e.order_id = NEW.order_id
      AND e.status = 'charged_back' AND e.status_detail IS NEW.chargeback_restitution_detail);
END;
CREATE TRIGGER payments_restitucion_update BEFORE UPDATE ON payments
WHEN NEW.chargeback_restitution_event_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'payments: restitucion no valida')
  WHERE NEW.valid IS NOT 1 OR NEW.status IS NOT 'charged_back' OR NEW.status_detail IS NOT NEW.chargeback_restitution_detail
    OR NOT EXISTS (SELECT 1 FROM payment_events e WHERE e.id = NEW.chargeback_restitution_event_id
      AND e.kind = 'restitucion_contracargo' AND e.mp_payment_id = NEW.payment_id AND e.order_id = NEW.order_id
      AND e.status = 'charged_back' AND e.status_detail IS NEW.chargeback_restitution_detail);
END;

-- 4. Bandeja de pagos por consultar (etapa B): avisos y pagos nuevos de una búsqueda
CREATE TABLE payment_notifications (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  source TEXT NOT NULL CHECK (source IN ('aviso', 'busqueda')),
  payment_id TEXT NOT NULL CHECK (length(payment_id) > 0),
  type TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  next_check_at TEXT,
  lease_run TEXT,
  processed_at TEXT
);
CREATE INDEX payment_notifications_pending ON payment_notifications (next_check_at) WHERE processed_at IS NULL;

CREATE TRIGGER payment_notifications_intentos BEFORE UPDATE ON payment_notifications
WHEN NEW.attempts < OLD.attempts
BEGIN SELECT RAISE(ABORT, 'payment_notifications: attempts no baja'); END;
CREATE TRIGGER payment_notifications_sin_delete BEFORE DELETE ON payment_notifications
BEGIN SELECT RAISE(ABORT, 'payment_notifications: no se borra'); END;

-- 5. Consultas a Mercado Pago desde el retorno (etapa A): una por pedido cada 10 segundos, y límites
-- por IP y global por minuto. Guarda el hash de la IP, nunca la IP; las filas se borran a las 24 horas
CREATE TABLE return_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  checked_at TEXT NOT NULL
);
CREATE INDEX return_checks_order ON return_checks (order_id, checked_at);
CREATE INDEX return_checks_ip ON return_checks (ip_hash, checked_at);
CREATE INDEX return_checks_time ON return_checks (checked_at);

-- 6. Límite de /mis-compras por email e IP (etapa C). Guarda hashes, nunca el email ni la IP
CREATE TABLE recovery_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  requested_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX recovery_requests_email ON recovery_requests (email_hash, requested_at);
CREATE INDEX recovery_requests_ip ON recovery_requests (ip_hash, requested_at);
