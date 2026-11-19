// Plazos de la reconciliación (MVP, sección 5), como funciones puras. Devuelven el próximo
// next_check_at en ISO UTC. Son decisiones operativas, no garantías.
//
// next_check_at nulo: pedido o pago todavía sin agendar (los anteriores a la etapa B). El Cron lo toma
// como vencido. NEVER: no se vuelve a consultar.

export const NEVER = '9999-12-31T00:00:00.000Z';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;

const iso = (time: number) => new Date(time).toISOString();

// Las fechas de orders vienen de datetime('now') ("AAAA-MM-DD HH:MM:SS", UTC) o ya en ISO
export function fromDb(value: string | null | undefined) {
  if (!value) return null;
  const time = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(time) ? null : time;
}

export interface OrderTimes {
  createdAt: number; // t0
  expiresAt: number | null; // V; sin dato, t0 + 24 horas (paso 11)
  closedAt: number | null; // C: cierre de la preferencia verificado
}

const expiry = (order: OrderTimes) => order.expiresAt ?? order.createdAt + DAY;

// La preferencia se verifica desde V, en cada revisión, hasta confirmar que ya no acepta pagos
export const needsClosure = (now: number, order: OrderTimes) => order.closedAt === null && now >= expiry(order);

// Búsqueda de pagos de un pedido: cada 15 minutos hasta V + 24 horas, cada 6 horas hasta el día 7,
// diaria hasta V + 30 días. Después: diaria hasta C + 30 días si el cierre está verificado, y
// semanal sin fin si no
export function orderNextCheck(now: number, order: OrderTimes) {
  const v = expiry(order);
  if (order.closedAt !== null && now >= Math.max(order.closedAt, v) + 30 * DAY) return NEVER;
  if (now < v + DAY) return iso(now + 15 * MINUTE);
  if (now < order.createdAt + 7 * DAY) return iso(now + 6 * HOUR);
  if (now < v + 30 * DAY || order.closedAt !== null) return iso(now + DAY);
  return iso(now + 7 * DAY);
}

export interface PaymentTimes {
  status: string;
  statusDetail: string | null;
  dateCreated: string | null;
  dateApproved: string | null;
  updatedAt: string; // última actualización en Mercado Pago (para un contracargo, su fecha aproximada)
}

const IN_PROGRESS = new Set(['pending', 'in_process', 'authorized', 'in_mediation']);

// Reverificación de un pago guardado, según su estado
export function paymentNextCheck(now: number, payment: PaymentTimes) {
  if (IN_PROGRESS.has(payment.status)) {
    const since = Date.parse(payment.dateCreated ?? '') || now;
    return iso(now + (now < since + 48 * HOUR ? 15 * MINUTE : HOUR));
  }
  if (payment.status === 'approved') {
    const age = now - (Date.parse(payment.dateApproved ?? '') || Date.parse(payment.updatedAt) || now);
    if (age < 30 * DAY) return iso(now + DAY);
    if (age < 180 * DAY) return iso(now + 7 * DAY);
    return age < 13 * MONTH ? iso(now + MONTH) : NEVER;
  }
  if (payment.status === 'charged_back') {
    if (payment.statusDetail === 'in_process') return iso(now + 7 * DAY);
    return now - (Date.parse(payment.updatedAt) || now) < 13 * MONTH ? iso(now + MONTH) : NEVER;
  }
  // refunded, rejected, cancelled y cualquier otro estado final
  return NEVER;
}
