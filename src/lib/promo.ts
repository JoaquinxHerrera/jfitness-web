// Promo por fecha: descuento directo sobre el precio normal de cada producto (ARS y USD), calculado en el
// servidor en cada visita. Vence sola: desde `endsAt` vuelven los precios normales sin tocar nada.
// Lo que se cobra sale de acá (db.ts aplica la promo al cargar el catálogo), así que carrito, pedido,
// Mercado Pago, PayPal y GA4 usan siempre el mismo precio. Un pedido ya iniciado conserva el suyo.
export interface Promo {
  percent: number;
  // Primer instante SIN promo (UTC)
  endsAt: string;
  label: string;
}

// Lanzamiento: 20% hasta el 31/12/2026 a las 23:59:59 de Argentina (UTC-3, sin horario de verano)
export const PROMO: Promo = {
  percent: 20,
  endsAt: '2027-01-01T03:00:00.000Z',
  label: 'Precio de lanzamiento hasta el 31/12',
};

// Fecha fija de las pruebas (astro.config.mjs); vacía o inexistente fuera de ellas
declare const __JF_PROMO_FECHA__: string | undefined;
export const promoNow = () =>
  typeof __JF_PROMO_FECHA__ === 'string' && __JF_PROMO_FECHA__ ? new Date(__JF_PROMO_FECHA__) : new Date();

export const activePromo = (now: Date = new Date(), promo: Promo = PROMO) =>
  now.getTime() < Date.parse(promo.endsAt) ? promo : null;

// Precio con descuento, en centavos enteros
export const discountedCents = (cents: number, promo: Promo) => Math.round((cents * (100 - promo.percent)) / 100);
