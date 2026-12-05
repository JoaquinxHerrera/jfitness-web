-- Botón de arrepentimiento (Disp. 954/2025): solicitudes recibidas desde /arrepentimiento, sin registro
-- ni inicio de sesión. Cada solicitud recibe un código que se muestra en pantalla y se manda por email.
-- No se cruza con pedidos ni se decide nada acá: la revisión y el reintegro son manuales (panel, solo
-- lectura). Guarda el email en claro porque hace falta para responder; la IP solo como HMAC.

CREATE TABLE withdrawal_requests (
  id TEXT PRIMARY KEY CHECK (length(id) = 32),
  -- Código para quien la pidió: "ARR-" y 8 caracteres en dos grupos. Patrones cortos: D1 rechaza los
  -- GLOB largos ("pattern too complex")
  code TEXT NOT NULL UNIQUE CHECK (length(code) = 13 AND code GLOB 'ARR-????-????' 
    AND NOT substr(code, 5, 4) GLOB '*[^A-Z0-9]*' AND NOT substr(code, 10, 4) GLOB '*[^A-Z0-9]*'),
  -- Email de la compra, normalizado (minúsculas, sin espacios)
  email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  -- Número de operación o de pedido, opcional, tal como lo escribió (letras, números y guiones)
  operation TEXT CHECK (operation IS NULL OR length(operation) BETWEEN 1 AND 64),
  -- HMAC-SHA256 en hexadecimal de la IP; NULL si no se pudo calcular
  ip_hash TEXT CHECK (ip_hash IS NULL OR length(ip_hash) = 64),
  -- ISO UTC ("AAAA-MM-DDTHH:MM:SS.sssZ"), comparable como texto
  created_at TEXT NOT NULL,
  -- Email con el código: un solo intento, sin reintentos automáticos
  email_status TEXT NOT NULL DEFAULT 'pendiente'
    CHECK (email_status IN ('pendiente', 'enviado', 'fallido', 'limitado', 'sin_configuracion')),
  email_error TEXT CHECK (email_error IS NULL OR length(email_error) <= 64),
  provider_message_id TEXT,
  email_sent_at TEXT,
  updated_at TEXT NOT NULL
);

-- Listado del panel y límites por tiempo
CREATE INDEX withdrawal_requests_time ON withdrawal_requests (created_at);
-- Límite de emails por dirección
CREATE INDEX withdrawal_requests_email ON withdrawal_requests (email, created_at);
-- Límite de solicitudes por IP
CREATE INDEX withdrawal_requests_ip ON withdrawal_requests (ip_hash, created_at);
