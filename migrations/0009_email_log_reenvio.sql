-- MVP, etapa E3: reenvío administrativo del acceso. Un reenvío es siempre un envío lógico NUEVO, de tipo
-- 'reenvio', sin modificar ni borrar los registros originales (docs/MVP-TIENDA.md, sección 7).
--
-- SQLite no permite cambiar un CHECK: se reconstruyen email_log y email_log_orders con los mismos datos.
-- Orden, para no dejar nunca una clave foránea colgada:
--   1. tablas nuevas, sin disparadores, y copia exacta de todas las filas;
--   2. se borra primero la hija vieja (email_log_orders) y después la madre vieja (email_log);
--   3. se renombran las nuevas (SQLite actualiza la referencia de email_log_orders al renombrar);
--   4. índices y disparadores, con las mismas reglas de 0007 y 0008 más las del tipo nuevo.
--
-- Qué cambia: kind admite 'reenvio' (un pedido, como 'acceso'), sin índice único por pedido (puede haber
-- varios reenvíos) y sin reintentos automáticos: un reenvío fallido es final, como una recuperación.

-- 1. Tablas nuevas y copia
CREATE TABLE email_log_nuevo (
  id TEXT PRIMARY KEY CHECK (length(id) = 32),
  kind TEXT NOT NULL CHECK (kind IN ('acceso', 'recuperacion', 'reenvio')),
  order_id TEXT REFERENCES orders(id),                 -- acceso y reenvío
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
  content_sealed_at TEXT
    CHECK (content_sealed_at IS NULL OR (strftime('%Y-%m-%dT%H:%M:%fZ', content_sealed_at) IS NOT NULL
      AND content_sealed_at = strftime('%Y-%m-%dT%H:%M:%fZ', content_sealed_at))),
  order_count INTEGER CHECK (order_count IS NULL OR order_count BETWEEN 1 AND 20),
  -- Cada tipo con sus vínculos
  CHECK ((kind IN ('acceso', 'reenvio') AND order_id IS NOT NULL AND recovery_request_id IS NULL AND email_hash IS NULL)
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
INSERT INTO email_log_nuevo (id, kind, order_id, recovery_request_id, email_hash, send_key, status, attempts, lease_id,
    lease_until, next_attempt_at, error_class, error_code, provider_message_id, created_at, updated_at, last_attempt_at,
    sent_at, content_sealed_at, order_count)
  SELECT id, kind, order_id, recovery_request_id, email_hash, send_key, status, attempts, lease_id,
    lease_until, next_attempt_at, error_class, error_code, provider_message_id, created_at, updated_at, last_attempt_at,
    sent_at, content_sealed_at, order_count
  FROM email_log;

CREATE TABLE email_log_orders_nuevo (
  email_id TEXT NOT NULL REFERENCES email_log_nuevo(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  access_version INTEGER NOT NULL CHECK (access_version >= 1),
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 20),   -- 1 = pedido más reciente
  PRIMARY KEY (email_id, order_id),
  UNIQUE (email_id, position)
);
INSERT INTO email_log_orders_nuevo (email_id, order_id, access_version, position)
  SELECT email_id, order_id, access_version, position FROM email_log_orders;

-- 2. Las viejas: primero la hija, así la madre nunca tiene filas que la referencien al borrarse
DROP TABLE email_log_orders;
DROP TABLE email_log;

-- 3. Nombres definitivos
ALTER TABLE email_log_nuevo RENAME TO email_log;
ALTER TABLE email_log_orders_nuevo RENAME TO email_log_orders;

-- 4. Índices (los de 0007, más uno por pedido para los reenvíos)
CREATE UNIQUE INDEX email_log_acceso ON email_log (order_id) WHERE kind = 'acceso';
CREATE INDEX email_log_pedido ON email_log (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX email_log_due ON email_log (status, next_attempt_at);
CREATE INDEX email_log_lease ON email_log (status, lease_until);
CREATE INDEX email_log_creado ON email_log (kind, created_at);
CREATE INDEX email_log_intento ON email_log (last_attempt_at);
CREATE INDEX email_log_recovery ON email_log (recovery_request_id);
CREATE INDEX email_log_orders_order ON email_log_orders (order_id);

-- Disparadores de 0007: trazabilidad (no se borra, la identidad no cambia, un estado final no se
-- reabre). Cambia solo "final": un fallido es final en todo lo que no sea un email de acceso
CREATE TRIGGER email_log_sin_delete BEFORE DELETE ON email_log
  BEGIN SELECT RAISE(ABORT, 'email_log no admite borrar'); END;
CREATE TRIGGER email_log_identidad
  BEFORE UPDATE OF id, kind, order_id, recovery_request_id, email_hash, send_key, created_at ON email_log
  BEGIN SELECT RAISE(ABORT, 'la identidad de un envío no cambia'); END;
CREATE TRIGGER email_log_final BEFORE UPDATE ON email_log
  WHEN OLD.status IN ('enviado', 'rechazado', 'cancelado', 'agotado', 'omitido')
    OR (OLD.status = 'fallido' AND OLD.kind <> 'acceso')
  BEGIN SELECT RAISE(ABORT, 'un envío terminado no cambia'); END;

CREATE TRIGGER email_log_orders_solo_al_crear BEFORE INSERT ON email_log_orders
  WHEN NOT EXISTS (SELECT 1 FROM email_log e WHERE e.id = NEW.email_id
                   AND e.status = 'pendiente' AND e.last_attempt_at IS NULL AND e.attempts = 0)
  BEGIN SELECT RAISE(ABORT, 'el contenido de un envío se fija al crearlo'); END;
CREATE TRIGGER email_log_orders_sin_update BEFORE UPDATE ON email_log_orders
  BEGIN SELECT RAISE(ABORT, 'email_log_orders no admite cambios'); END;
CREATE TRIGGER email_log_orders_sin_delete BEFORE DELETE ON email_log_orders
  BEGIN SELECT RAISE(ABORT, 'email_log_orders no admite borrar'); END;

-- Disparadores de 0008: cierre del contenido. Un reenvío, como un acceso, lleva exactamente su pedido
CREATE TRIGGER email_log_nace_abierto BEFORE INSERT ON email_log
  WHEN NEW.content_sealed_at IS NOT NULL OR NEW.order_count IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'el contenido se cierra después de crear el envío'); END;

CREATE TRIGGER email_log_cierre BEFORE UPDATE OF content_sealed_at, order_count ON email_log
  WHEN OLD.content_sealed_at IS NOT NULL
    OR NEW.content_sealed_at IS NULL OR NEW.order_count IS NULL
    OR typeof(NEW.order_count) <> 'integer'
    OR OLD.status <> 'pendiente' OR OLD.attempts <> 0
    OR NEW.order_count <> (SELECT count(*) FROM email_log_orders WHERE email_id = OLD.id)
    OR NEW.order_count <> (SELECT COALESCE(max(position), 0) FROM email_log_orders WHERE email_id = OLD.id)
    OR (OLD.kind IN ('acceso', 'reenvio') AND (NEW.order_count <> 1
        OR NOT EXISTS (SELECT 1 FROM email_log_orders WHERE email_id = OLD.id AND order_id = OLD.order_id)))
  BEGIN SELECT RAISE(ABORT, 'cierre de contenido inválido o repetido'); END;

CREATE TRIGGER email_log_orders_cerrado BEFORE INSERT ON email_log_orders
  WHEN EXISTS (SELECT 1 FROM email_log e WHERE e.id = NEW.email_id AND e.content_sealed_at IS NOT NULL)
  BEGIN SELECT RAISE(ABORT, 'el contenido del envío está cerrado'); END;

CREATE TRIGGER email_log_sin_cierre_no_avanza BEFORE UPDATE OF status ON email_log
  WHEN OLD.content_sealed_at IS NULL AND NEW.status NOT IN ('pendiente', 'cancelado')
  BEGIN SELECT RAISE(ABORT, 'un envío sin contenido cerrado no se reserva ni se envía'); END;

CREATE TRIGGER email_log_fechas_insert BEFORE INSERT ON email_log
  WHEN strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at) IS NULL
    OR strftime('%Y-%m-%dT%H:%M:%fZ', NEW.updated_at) IS NULL
    OR (NEW.next_attempt_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.next_attempt_at) IS NULL)
    OR (NEW.lease_until IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.lease_until) IS NULL)
    OR (NEW.last_attempt_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.last_attempt_at) IS NULL)
    OR (NEW.sent_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.sent_at) IS NULL)
  BEGIN SELECT RAISE(ABORT, 'fecha no interpretable en email_log'); END;
CREATE TRIGGER email_log_fechas_update BEFORE UPDATE ON email_log
  WHEN strftime('%Y-%m-%dT%H:%M:%fZ', NEW.updated_at) IS NULL
    OR (NEW.next_attempt_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.next_attempt_at) IS NULL)
    OR (NEW.lease_until IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.lease_until) IS NULL)
    OR (NEW.last_attempt_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.last_attempt_at) IS NULL)
    OR (NEW.sent_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.sent_at) IS NULL)
  BEGIN SELECT RAISE(ABORT, 'fecha no interpretable en email_log'); END;

CREATE TRIGGER email_log_orders_enteros BEFORE INSERT ON email_log_orders
  WHEN typeof(NEW.position) <> 'integer' OR typeof(NEW.access_version) <> 'integer'
  BEGIN SELECT RAISE(ABORT, 'posición y versión tienen que ser enteros'); END;

CREATE TRIGGER email_log_enteros_insert BEFORE INSERT ON email_log
  WHEN typeof(NEW.attempts) <> 'integer'
    OR (NEW.recovery_request_id IS NOT NULL AND typeof(NEW.recovery_request_id) <> 'integer')
  BEGIN SELECT RAISE(ABORT, 'attempts y recovery_request_id tienen que ser enteros'); END;
CREATE TRIGGER email_log_enteros_update BEFORE UPDATE OF attempts ON email_log
  WHEN typeof(NEW.attempts) <> 'integer'
  BEGIN SELECT RAISE(ABORT, 'attempts tiene que ser entero'); END;
