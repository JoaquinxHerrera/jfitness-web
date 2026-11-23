-- MVP, etapa C (docs/MVP-TIENDA.md, sección 6): límite de intentos de canje del enlace del email
-- (POST /api/acceso) por IP. Guarda solo un HMAC de la IP, nunca la IP; las filas se borran a las 24 horas.

CREATE TABLE access_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- HMAC-SHA256 en hexadecimal de la IP normalizada (IPv6 por su prefijo /64)
  ip_hash TEXT NOT NULL CHECK (length(ip_hash) = 64),
  -- ISO UTC ("AAAA-MM-DDTHH:MM:SS.sssZ"), comparable como texto
  attempted_at TEXT NOT NULL
);

-- Contar los intentos de una IP en la ventana
CREATE INDEX access_attempts_ip ON access_attempts (ip_hash, attempted_at);
-- Borrar las filas viejas
CREATE INDEX access_attempts_time ON access_attempts (attempted_at);
