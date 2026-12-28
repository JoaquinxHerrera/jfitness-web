// Embudo (migración 0014): suma 1 a un contador por día de Argentina, producto y paso. Solo el número:
// no se guarda nada de quien visita. Lo usan la ficha del producto ('vista') y el carrito ('carrito');
// los pasos de pago salen de los pedidos (admin/src/funnel.ts).
// - Corre después de responder (waitUntil) y nunca lanza: si falla, solo se pierde ese conteo.
// - Las visitas de robots conocidos (buscadores, vistas previas de enlaces, monitores, scripts) no
//   cuentan. Algunos se cuelan igual: el número es aproximado.
export type FunnelStep = 'vista' | 'carrito';

// Día de Argentina (UTC-3, sin horario de verano), AAAA-MM-DD
export const funnelDay = (now = new Date()) => new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);

const ROBOT = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegram|preview|headless|lighthouse|curl|wget|python|go-http|java\/|okhttp|node|undici|axios|monitor|uptime/i;
export const isRobot = (userAgent: string | null) => !userAgent || ROBOT.test(userAgent);

export async function countStep(db: D1Database, productId: string, step: FunnelStep, now = new Date()) {
  try {
    await db.prepare(`INSERT INTO funnel_counts (day, product_id, step, count) VALUES (?, ?, ?, 1)
      ON CONFLICT (day, product_id, step) DO UPDATE SET count = count + 1`).bind(funnelDay(now), productId, step).run();
  } catch (failure) {
    console.error('No se pudo contar el paso del embudo:', failure instanceof Error ? failure.message : 'error');
  }
}
