-- Embudo (panel, sección Embudo): cuántas veces se abrió la ficha de cada producto y cuántas veces se
-- agregó al carrito, por día de Argentina. Solo el número: ningún dato de quien visita (ni IP, ni
-- cookie, ni email, ni hora exacta). Los pasos de pago salen de los pedidos, no de esta tabla.
CREATE TABLE funnel_counts (
  day TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  product_id TEXT NOT NULL,
  step TEXT NOT NULL CHECK (step IN ('vista', 'carrito')),
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (day, product_id, step)
) WITHOUT ROWID;
