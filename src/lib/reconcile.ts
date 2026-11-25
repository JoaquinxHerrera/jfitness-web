// Reconciliación (MVP, sección 5): una corrida del Cron, cada 15 minutos, en el Worker del panel.
//
// - Presupuesto: un contador envuelve todas las llamadas a D1 y a Mercado Pago y nunca deja pasar
//   de 47 por corrida. Una unidad solo empieza si quedan llamadas para toda la unidad y para el batch
//   final que libera las reservas.
// - Tiempo: una unidad solo empieza antes de la hora límite (10 minutos desde el inicio).
// - Reservas: la primera llamada toma el trabajo vencido de forma atómica (UPDATE … RETURNING) y lo
//   marca con el id de la corrida (lease_run) por 30 minutos. Dos corridas nunca toman lo mismo.
// - Las escrituras de agenda (next_check_at, search_offset, procesado) exigen que la reserva siga
//   siendo de esta corrida. Guardar un pago no lo exige: es idempotente (mp_updated_at, ON CONFLICT).
// - Al terminar, lo reservado y no procesado queda vencido de nuevo, para la próxima corrida.
// - Sin tabla de corridas: el resumen va a los registros del Worker (sin datos personales ni tokens).
//
// Lo agendado como nulo (pedidos y pagos anteriores a la etapa B) cuenta como vencido.
import { getPayment, getPreference, searchPayments, searchPreferences, SEARCH_LIMIT, type MercadoPagoConfig } from './mercadopago.ts';
import { processEntry } from './notifications.ts';
import { applyPayment } from './payments.ts';
import { fromDb, needsClosure, orderNextCheck, paymentNextCheck } from './schedule.ts';

export const CALL_LIMIT = 47;
export const RUN_DEADLINE_MS = 10 * 60_000;
export const LEASE_MS = 30 * 60_000;
// Llamadas fijas: el batch que reserva y el que libera
const FIXED_CALLS = 2;
// Llamadas por unidad
const ENTRY_CALLS = 3; // getPayment + batch; si el batch falla, anotar el intento
const UNIT_CALLS = 2; // consulta a Mercado Pago + batch
const HOUR = 3_600_000;

export class BudgetExceeded extends Error {}

export interface RunOptions {
  now?: () => number;
  limit?: number;
  deadlineMs?: number;
  run?: string;
  pageSize?: number;
}

export interface RunSummary {
  run: string;
  calls: number;
  entries: number;
  payments: number;
  orders: number;
  closures: number;
  pages: number;
  queued: number;
  errors: string[];
  stopped: 'terminó' | 'presupuesto' | 'hora límite' | 'error al reservar';
}

const randomHex = (size: number) => [...crypto.getRandomValues(new Uint8Array(size))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const iso = (time: number) => new Date(time).toISOString();

// D1 con cada llamada contada: prepare no llama; run, all, first y batch sí. También la usa la fase de
// emails del Cron (email-queue.ts)
export function countingDb(db: D1Database, count: () => void): D1Database {
  const wrap = (statement: any): any => ({
    raw: statement,
    bind: (...args: unknown[]) => wrap(statement.bind(...args)),
    run: () => { count(); return statement.run(); },
    all: () => { count(); return statement.all(); },
    first: (column?: string) => { count(); return statement.first(column); },
  });
  return {
    prepare: (query: string) => wrap(db.prepare(query)),
    batch: (statements: any[]) => { count(); return db.batch(statements.map((statement) => statement.raw ?? statement)); },
  } as unknown as D1Database;
}

const RESERVE = {
  entries: `UPDATE payment_notifications SET lease_run = ?1, next_check_at = ?2
    WHERE id IN (SELECT id FROM payment_notifications WHERE processed_at IS NULL AND (next_check_at IS NULL OR next_check_at <= ?3)
      ORDER BY next_check_at LIMIT ?4)
    RETURNING id, source, payment_id`,
  payments: `UPDATE payments SET lease_run = ?1, next_check_at = ?2
    WHERE payment_id IN (SELECT payment_id FROM payments WHERE next_check_at IS NULL OR next_check_at <= ?3 ORDER BY next_check_at LIMIT ?4)
    RETURNING payment_id`,
  orders: `UPDATE orders SET lease_run = ?1, next_check_at = ?2
    WHERE id IN (SELECT id FROM orders WHERE next_check_at IS NULL OR next_check_at <= ?3 ORDER BY next_check_at, created_at LIMIT ?4)
    RETURNING id, created_at, checkout_expires_at, mp_preference_id, preference_closed_verified_at, search_offset`,
};

// Lo que siga reservado por esta corrida vuelve a quedar vencido
const RELEASE = ['payment_notifications', 'payments', 'orders'].map((table) =>
  `UPDATE ${table} SET lease_run = NULL, next_check_at = ?2 WHERE lease_run = ?1`);

// Un pago nuevo de una búsqueda va a la bandeja, salvo que ya esté guardado (tiene su propia agenda)
const QUEUE = `INSERT INTO payment_notifications (id, source, payment_id, type, next_check_at)
  SELECT 'busqueda:' || ?1, 'busqueda', ?1, 'payment', ?2 WHERE NOT EXISTS (SELECT 1 FROM payments WHERE payment_id = ?1)
  ON CONFLICT (id) DO NOTHING`;

export async function runReconciliation(rawDb: D1Database, baseConfig: MercadoPagoConfig, options: RunOptions = {}): Promise<RunSummary> {
  const clock = options.now ?? Date.now;
  const start = clock();
  const deadline = start + (options.deadlineMs ?? RUN_DEADLINE_MS);
  const limit = options.limit ?? CALL_LIMIT;
  const run = options.run ?? `cron-${randomHex(8)}`;
  const summary: RunSummary = { run, calls: 0, entries: 0, payments: 0, orders: 0, closures: 0, pages: 0, queued: 0, errors: [], stopped: 'terminó' };
  const count = () => {
    if (summary.calls >= limit) throw new BudgetExceeded('presupuesto agotado');
    summary.calls += 1;
  };
  const baseFetch = baseConfig.fetch ?? fetch;
  const config: MercadoPagoConfig = { ...baseConfig, fetch: ((input: RequestInfo | URL, init?: RequestInit) => { count(); return baseFetch(input, init); }) as typeof fetch };
  const db = countingDb(rawDb, count);
  // Una unidad solo empieza si quedan llamadas para ella y para el batch final, y antes de la hora límite
  const canStart = (calls: number) => {
    if (clock() >= deadline) { summary.stopped = 'hora límite'; return false; }
    if (limit - summary.calls < calls + 1) { summary.stopped = 'presupuesto'; return false; }
    return true;
  };
  const failed = (what: string, failure: unknown) => summary.errors.push(`${what}: ${failure instanceof Error ? failure.message : 'error'}`);
  const maxUnits = Math.max(0, Math.floor((limit - FIXED_CALLS) / UNIT_CALLS));

  let reserved: any[][];
  try {
    const lease = iso(start + LEASE_MS);
    const now = iso(start);
    const results = await db.batch<any>([
      db.prepare(RESERVE.entries).bind(run, lease, now, Math.floor((limit - FIXED_CALLS) / ENTRY_CALLS)),
      db.prepare(RESERVE.payments).bind(run, lease, now, maxUnits),
      db.prepare(RESERVE.orders).bind(run, lease, now, maxUnits),
    ]);
    reserved = results.map((result) => result.results ?? []);
  } catch (failure) {
    failed('reserva', failure);
    summary.stopped = 'error al reservar';
    console.log(JSON.stringify({ reconciliacion: summary }));
    return summary;
  }
  const [entries, payments, orders] = reserved;

  try {
    work: {
      // 1. Bandeja: avisos que fallaron y pagos nuevos de búsquedas anteriores
      for (const entry of entries) {
        if (!canStart(ENTRY_CALLS)) break work;
        const result = await processEntry(db, config, { id: entry.id, paymentId: entry.payment_id, source: entry.source }, run, clock());
        if (result.ok) summary.entries += 1;
        else summary.errors.push(`bandeja ${entry.id}: ${result.error}`);
      }
      // 2. Reverificación de pagos guardados, según su estado
      for (const { payment_id: id } of payments) {
        if (!canStart(UNIT_CALLS)) break work;
        try {
          const payment = await getPayment(config, id);
          const now = clock();
          const next = payment ? paymentNextCheck(now, payment) : iso(now + HOUR);
          const release = db.prepare('UPDATE payments SET lease_run = NULL, next_check_at = ?3 WHERE payment_id = ?1 AND lease_run = ?2').bind(id, run, next);
          if (payment) await applyPayment(db, config, payment, 'reverificacion', [release], now);
          else await release.run();
          summary.payments += 1;
        } catch (failure) {
          if (failure instanceof BudgetExceeded) throw failure;
          failed(`pago ${id}`, failure);
        }
      }
      // 3. Pedidos: cierre de la preferencia y búsqueda de pagos, página por página
      for (const order of orders) {
        const times = { createdAt: fromDb(order.created_at) ?? start, expiresAt: fromDb(order.checkout_expires_at), closedAt: fromDb(order.preference_closed_verified_at) };
        try {
          if (needsClosure(clock(), times)) {
            if (!canStart(UNIT_CALLS)) break work;
            // Un error al verificar el cierre no impide buscar los pagos: se reintenta en la próxima revisión
            try {
              const preference = order.mp_preference_id
                ? await getPreference(config, order.mp_preference_id)
                : (await searchPreferences(config, order.id))[0] ?? null;
              const now = clock();
              if (preference?.expires && preference.expirationDateTo && Date.parse(preference.expirationDateTo) <= now) {
                await db.prepare('UPDATE orders SET preference_closed_verified_at = ?3 WHERE id = ?1 AND lease_run = ?2 AND preference_closed_verified_at IS NULL')
                  .bind(order.id, run, iso(now)).run();
                times.closedAt = now;
              }
              summary.closures += 1;
            } catch (failure) {
              if (failure instanceof BudgetExceeded) throw failure;
              failed(`cierre ${order.id}`, failure);
            }
          }
          let offset = Number(order.search_offset) || 0;
          for (;;) {
            if (!canStart(UNIT_CALLS)) break work;
            const page = await searchPayments(config, order.id, offset, options.pageSize ?? SEARCH_LIMIT);
            const now = clock();
            offset += page.read;
            const done = page.read === 0 || offset >= page.total;
            const statements = page.ids.map((id) => db.prepare(QUEUE).bind(id, iso(now)));
            statements.push(done
              ? db.prepare('UPDATE orders SET search_offset = 0, next_check_at = ?3, lease_run = NULL WHERE id = ?1 AND lease_run = ?2')
                .bind(order.id, run, orderNextCheck(now, times))
              : db.prepare('UPDATE orders SET search_offset = ?3 WHERE id = ?1 AND lease_run = ?2').bind(order.id, run, offset));
            const results = await db.batch<any>(statements);
            summary.pages += 1;
            summary.queued += results.slice(0, page.ids.length).reduce((total, result) => total + (result.meta?.changes ?? 0), 0);
            if (done) break;
          }
          summary.orders += 1;
        } catch (failure) {
          if (failure instanceof BudgetExceeded) throw failure;
          failed(`pedido ${order.id}`, failure);
        }
      }
    }
  } finally {
    // Siempre queda una llamada para liberar: canStart la reserva
    try {
      await db.batch(RELEASE.map((query) => db.prepare(query).bind(run, iso(clock()))));
    } catch (failure) {
      failed('liberar', failure);
    }
    console.log(JSON.stringify({ reconciliacion: { ...summary, errors: summary.errors.slice(0, 20) } }));
  }
  return summary;
}
