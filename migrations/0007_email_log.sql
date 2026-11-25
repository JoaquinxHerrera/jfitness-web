-- MVP, etapa D (docs/MVP-TIENDA.md, secciones 6 y 7): envíos de email de acceso y de recuperación,
-- con reserva, reintentos y trazabilidad. Nunca guarda emails en claro, credenciales, enlaces,
-- asuntos, cuerpos, respuestas del proveedor ni secretos.

-- Fecha de corte, fija: solo los pedidos pagados desde que se aplica esta migración reciben el email
-- de acceso automático. Mismo formato que orders.paid_at (datetime('now'): 'AAAA-MM-DD HH:MM:SS' UTC)
CREATE TABLE email_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  access_emails_since TEXT NOT NULL CHECK (access_emails_since = datetime(access_emails_since))
);
INSERT INTO email_settings (id, access_emails_since) VALUES (1, datetime('now'));
CREATE TRIGGER email_settings_fija_update BEFORE UPDATE ON email_settings
  BEGIN SELECT RAISE(ABORT, 'la fecha de corte no cambia'); END;
CREATE TRIGGER email_settings_fija_delete BEFORE DELETE ON email_settings
  BEGIN SELECT RAISE(ABORT, 'la fecha de corte no se borra'); END;

-- Un envío lógico por fila. Fechas en ISO UTC con milisegundos (new Date().toISOString())
CREATE TABLE email_log (
  id TEXT PRIMARY KEY CHECK (length(id) = 32),
  kind TEXT NOT NULL CHECK (kind IN ('acceso', 'recuperacion')),
  order_id TEXT REFERENCES orders(id),                 -- solo acceso
  recovery_request_id INTEGER,                         -- solo recuperación; sin FK: recovery_requests se borra a las 48 h
  email_hash TEXT CHECK (email_hash IS NULL OR length(email_hash) = 64),
  send_key TEXT NOT NULL UNIQUE CHECK (length(send_key) = 32),
  status TEXT NOT NULL CHECK (status IN
    ('pendiente', 'enviando', 'enviado', 'fallido', 'rechazado', 'cancelado', 'agotado', 'omitido')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_id TEXT CHECK (lease_id IS NULL OR length(lease_id) = 32),
  lease_until TEXT CHECK (lease_until IS NULL OR lease_until = strftime('%Y-%m-%dT%H:%M:%fZ', lease_until)),
  next_attempt_at TEXT CHECK (next_attempt_at IS NULL OR next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', next_attempt_at)),
  error_class TEXT CHECK (error_class IS NULL OR error_class IN
    ('temporal', 'incierto', 'limite', 'autenticacion', 'configuracion', 'direccion',
     'contenido', 'revocado', 'sin_acceso', 'cupo')),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) <= 64),
  provider_message_id TEXT CHECK (provider_message_id IS NULL OR length(provider_message_id) <= 64),
  created_at TEXT NOT NULL CHECK (created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at)),
  updated_at TEXT NOT NULL CHECK (updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at)),
  last_attempt_at TEXT CHECK (last_attempt_at IS NULL OR last_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_attempt_at)),
  sent_at TEXT CHECK (sent_at IS NULL OR sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', sent_at)),
  -- Cada tipo con sus vínculos
  CHECK ((kind = 'acceso' AND order_id IS NOT NULL AND recovery_request_id IS NULL AND email_hash IS NULL)
      OR (kind = 'recuperacion' AND order_id IS NULL AND recovery_request_id IS NOT NULL AND email_hash IS NOT NULL)),
  -- Reserva: solo en 'enviando', y siempre completa
  CHECK ((status = 'enviando') = (lease_id IS NOT NULL AND lease_until IS NOT NULL)),
  -- Próximo intento: obligatorio en pendiente y en un fallido de acceso; nunca en los demás
  CHECK (CASE
    WHEN status = 'pendiente' THEN next_attempt_at IS NOT NULL
    WHEN status = 'fallido' AND kind = 'acceso' THEN next_attempt_at IS NOT NULL
    ELSE next_attempt_at IS NULL END),
  CHECK (status <> 'enviado' OR sent_at IS NOT NULL),
  CHECK (status <> 'omitido' OR (kind = 'recuperacion' AND error_class = 'cupo')),
  CHECK (error_class <> 'cupo' OR status = 'omitido')
);
CREATE UNIQUE INDEX email_log_acceso ON email_log (order_id) WHERE kind = 'acceso';
CREATE INDEX email_log_due ON email_log (status, next_attempt_at);
CREATE INDEX email_log_lease ON email_log (status, lease_until);
CREATE INDEX email_log_creado ON email_log (kind, created_at);
CREATE INDEX email_log_intento ON email_log (last_attempt_at);
CREATE INDEX email_log_recovery ON email_log (recovery_request_id);

-- Trazabilidad: no se borra, la identidad no cambia y un estado final no se reabre
CREATE TRIGGER email_log_sin_delete BEFORE DELETE ON email_log
  BEGIN SELECT RAISE(ABORT, 'email_log no admite borrar'); END;
CREATE TRIGGER email_log_identidad
  BEFORE UPDATE OF id, kind, order_id, recovery_request_id, email_hash, send_key, created_at ON email_log
  BEGIN SELECT RAISE(ABORT, 'la identidad de un envío no cambia'); END;
CREATE TRIGGER email_log_final BEFORE UPDATE ON email_log
  WHEN OLD.status IN ('enviado', 'rechazado', 'cancelado', 'agotado', 'omitido')
    OR (OLD.status = 'fallido' AND OLD.kind = 'recuperacion')
  BEGIN SELECT RAISE(ABORT, 'un envío terminado no cambia'); END;

-- Contenido de cada envío: qué pedidos lleva y con qué versión se firma cada enlace. Inmutable
CREATE TABLE email_log_orders (
  email_id TEXT NOT NULL REFERENCES email_log(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  access_version INTEGER NOT NULL CHECK (access_version >= 1),
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 20),   -- 1 = pedido más reciente
  PRIMARY KEY (email_id, order_id),
  UNIQUE (email_id, position)
);
CREATE INDEX email_log_orders_order ON email_log_orders (order_id);

-- Solo se agregan pedidos a un envío recién creado: pendiente y sin ningún intento
CREATE TRIGGER email_log_orders_solo_al_crear BEFORE INSERT ON email_log_orders
  WHEN NOT EXISTS (SELECT 1 FROM email_log e WHERE e.id = NEW.email_id
                   AND e.status = 'pendiente' AND e.last_attempt_at IS NULL AND e.attempts = 0)
  BEGIN SELECT RAISE(ABORT, 'el contenido de un envío se fija al crearlo'); END;
CREATE TRIGGER email_log_orders_sin_update BEFORE UPDATE ON email_log_orders
  BEGIN SELECT RAISE(ABORT, 'email_log_orders no admite cambios'); END;
CREATE TRIGGER email_log_orders_sin_delete BEFORE DELETE ON email_log_orders
  BEGIN SELECT RAISE(ABORT, 'email_log_orders no admite borrar'); END;

-- Límite de /mis-compras (recovery_requests, migración 0005): el conteo global por hora
CREATE INDEX recovery_requests_time ON recovery_requests (requested_at);
