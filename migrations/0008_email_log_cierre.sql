-- MVP, etapa D: el contenido de cada envío (email_log_orders) queda cerrado en el mismo batch que lo
-- crea. Después del cierre no entra ningún pedido más, y un envío sin cerrar no se reserva ni se envía.
-- Además valida que todas las fechas de email_log sean interpretables: los CHECK de 0007 comparan con
-- strftime(), que devuelve NULL para un texto no interpretable, y un CHECK que da NULL no falla.
-- No modifica 0007: agrega dos columnas a email_log (vacía al aplicarse) y disparadores nuevos.

ALTER TABLE email_log ADD COLUMN content_sealed_at TEXT
  CHECK (content_sealed_at IS NULL OR (strftime('%Y-%m-%dT%H:%M:%fZ', content_sealed_at) IS NOT NULL
    AND content_sealed_at = strftime('%Y-%m-%dT%H:%M:%fZ', content_sealed_at)));
ALTER TABLE email_log ADD COLUMN order_count INTEGER
  CHECK (order_count IS NULL OR order_count BETWEEN 1 AND 20);

-- Un envío nace abierto: el cierre es un UPDATE posterior, después de cargar sus pedidos
CREATE TRIGGER email_log_nace_abierto BEFORE INSERT ON email_log
  WHEN NEW.content_sealed_at IS NOT NULL OR NEW.order_count IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'el contenido se cierra después de crear el envío'); END;

-- Cerrar: una sola vez, sobre un envío pendiente y sin intentos, con la cantidad exacta de pedidos
-- cargados y posiciones 1..n sin huecos. Acceso: exactamente su propio pedido
CREATE TRIGGER email_log_cierre BEFORE UPDATE OF content_sealed_at, order_count ON email_log
  WHEN OLD.content_sealed_at IS NOT NULL
    OR NEW.content_sealed_at IS NULL OR NEW.order_count IS NULL
    OR typeof(NEW.order_count) <> 'integer'
    OR OLD.status <> 'pendiente' OR OLD.attempts <> 0
    OR NEW.order_count <> (SELECT count(*) FROM email_log_orders WHERE email_id = OLD.id)
    OR NEW.order_count <> (SELECT COALESCE(max(position), 0) FROM email_log_orders WHERE email_id = OLD.id)
    OR (OLD.kind = 'acceso' AND (NEW.order_count <> 1
        OR NOT EXISTS (SELECT 1 FROM email_log_orders WHERE email_id = OLD.id AND order_id = OLD.order_id)))
  BEGIN SELECT RAISE(ABORT, 'cierre de contenido inválido o repetido'); END;

-- Con el contenido cerrado no entra ningún pedido más (UPDATE y DELETE ya los prohíbe 0007)
CREATE TRIGGER email_log_orders_cerrado BEFORE INSERT ON email_log_orders
  WHEN EXISTS (SELECT 1 FROM email_log e WHERE e.id = NEW.email_id AND e.content_sealed_at IS NOT NULL)
  BEGIN SELECT RAISE(ABORT, 'el contenido del envío está cerrado'); END;

-- Sin contenido cerrado, un envío solo puede seguir pendiente o cancelarse: nunca reservarse ni enviarse
CREATE TRIGGER email_log_sin_cierre_no_avanza BEFORE UPDATE OF status ON email_log
  WHEN OLD.content_sealed_at IS NULL AND NEW.status NOT IN ('pendiente', 'cancelado')
  BEGIN SELECT RAISE(ABORT, 'un envío sin contenido cerrado no se reserva ni se envía'); END;

-- Fechas interpretables (complementa los CHECK de 0007, que no rechazan un texto no interpretable)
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

-- Posiciones y versiones enteras: la afinidad INTEGER de 0007 guarda 1.5 como REAL, que pasa
-- CHECK (position BETWEEN 1 AND 20) y permitiría un cierre con huecos
CREATE TRIGGER email_log_orders_enteros BEFORE INSERT ON email_log_orders
  WHEN typeof(NEW.position) <> 'integer' OR typeof(NEW.access_version) <> 'integer'
  BEGIN SELECT RAISE(ABORT, 'posición y versión tienen que ser enteros'); END;

-- Contadores e identificadores enteros en email_log. recovery_request_id no tiene FK (0007) y su
-- UPDATE ya lo rechaza email_log_identidad: solo hace falta controlarlo al insertar
CREATE TRIGGER email_log_enteros_insert BEFORE INSERT ON email_log
  WHEN typeof(NEW.attempts) <> 'integer'
    OR (NEW.recovery_request_id IS NOT NULL AND typeof(NEW.recovery_request_id) <> 'integer')
  BEGIN SELECT RAISE(ABORT, 'attempts y recovery_request_id tienen que ser enteros'); END;
CREATE TRIGGER email_log_enteros_update BEFORE UPDATE OF attempts ON email_log
  WHEN typeof(NEW.attempts) <> 'integer'
  BEGIN SELECT RAISE(ABORT, 'attempts tiene que ser entero'); END;
