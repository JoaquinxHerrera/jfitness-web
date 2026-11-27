// Fase de emails del Cron (MVP, etapa D2.2, secciones 5, 7 y 9). Corre en la misma invocación que la
// reconciliación y DESPUÉS de ella: los pagos tienen prioridad y los emails usan lo que sobra del
// presupuesto de 47 llamadas y de la hora límite de la corrida.
//
// - Primera llamada (un batch): cierra como resultado incierto las recuperaciones que quedaron
//   'enviando' con la reserva vencida (no se reintentan: quien la pidió puede volver a pedirla); cierra
//   como fallidas sin intento las recuperaciones que siguen 'pendiente' más de 10 minutos después de
//   crearse (el proceso murió antes de tomarlas; su dirección no está en la base, así que nunca se
//   podrían mandar), y busca pedidos pagados desde la fecha de corte que todavía no tienen su email de
//   acceso (el retorno o el aviso no llegaron a crearlo, o no había configuración de email).
// - Crear el envío de cada uno de esos pedidos: una llamada (createAccessSend).
// - Buscar los envíos vencidos: una llamada.
// - Cada intento: tomar el envío y leer su contenido (un batch) + Resend + guardar el resultado = 3.
// - Un error de cuota, de clave o de configuración pausa la fase: fallaría igual con los demás.
// Nada de lo que se registra tiene datos personales, enlaces ni claves.
import { ENTITLED } from './downloads.ts';
import { attemptSend, CLAIMABLE, createAccessSend, type EmailConfig } from './email.ts';
import { BudgetExceeded, CALL_LIMIT, countingDb, RUN_DEADLINE_MS } from './reconcile.ts';

const FIRST_CALLS = 1;
const CREATE_CALLS = 1;
const SELECT_CALLS = 1;
export const SEND_CALLS = 3;
export const SWEEP_LIMIT = 10;
// Una recuperación se intenta en la misma petición que la crea, en segundos. Si sigue 'pendiente' pasado
// este plazo (el mismo de una reserva), nadie la va a tomar
export const ABANDONED_RECOVERY_MINUTES = 10;

export interface EmailRunSummary {
  calls: number;
  closed: number;
  abandoned: number;
  // Reenvíos trabados o abandonados cerrados (etapa E3)
  resends: number;
  created: number;
  attempts: number;
  sent: number;
  failed: number;
  other: number;
  errors: string[];
  stopped: 'terminó' | 'presupuesto' | 'hora límite' | 'pausa';
}

export interface EmailRunOptions {
  // Llamadas disponibles para esta fase (lo que dejó la reconciliación); nunca más de 47
  limit?: number;
  // Hora límite de la corrida (la misma de la reconciliación)
  deadline?: number;
  now?: () => number;
  sweepLimit?: number;
}

const iso = (time: number) => new Date(time).toISOString();

export async function runEmailQueue(rawDb: D1Database, baseConfig: EmailConfig, options: EmailRunOptions = {}): Promise<EmailRunSummary> {
  const clock = options.now ?? Date.now;
  const deadline = options.deadline ?? clock() + RUN_DEADLINE_MS;
  const limit = Math.max(0, Math.min(options.limit ?? CALL_LIMIT, CALL_LIMIT));
  const summary: EmailRunSummary = { calls: 0, closed: 0, abandoned: 0, resends: 0, created: 0, attempts: 0, sent: 0, failed: 0, other: 0, errors: [], stopped: 'terminó' };
  const count = () => {
    if (summary.calls >= limit) throw new BudgetExceeded('presupuesto agotado');
    summary.calls += 1;
  };
  const baseFetch = baseConfig.fetch ?? fetch;
  const config: EmailConfig = { ...baseConfig, fetch: ((input: RequestInfo | URL, init?: RequestInit) => { count(); return baseFetch(input, init); }) as typeof fetch };
  const db = countingDb(rawDb, count);
  // Un paso solo empieza si quedan llamadas para él y antes de la hora límite
  const canStart = (calls: number) => {
    if (clock() >= deadline) { summary.stopped = 'hora límite'; return false; }
    if (limit - summary.calls < calls) { summary.stopped = 'presupuesto'; return false; }
    return true;
  };
  const failed = (what: string, failure: unknown) => summary.errors.push(`${what}: ${failure instanceof Error ? failure.message : 'error'}`);

  try {
    work: {
      // 1. Recuperaciones trabadas y pedidos pagados sin email de acceso. Solo se buscan los pedidos que
      // se pueden crear y además intentar en esta corrida
      if (!canStart(FIRST_CALLS + SELECT_CALLS)) break work;
      const sweep = Math.max(0, Math.min(options.sweepLimit ?? SWEEP_LIMIT,
        Math.floor((limit - summary.calls - FIRST_CALLS - SELECT_CALLS) / (CREATE_CALLS + SEND_CALLS))));
      const at = clock();
      const now = iso(at);
      const [closed, abandoned, resends, pending] = await db.batch<any>([
        db.prepare(`UPDATE email_log SET status = 'fallido', lease_id = NULL, lease_until = NULL, error_class = 'incierto',
            error_code = 'reserva_vencida', updated_at = ?1
          WHERE kind = 'recuperacion' AND status = 'enviando' AND lease_until <= ?1`).bind(now),
        // Abandonadas: nunca se tomaron (sin intentos). Una sola sentencia condicionada al estado: si otra
        // corrida o la petición que la creó la tomó o la cerró antes, ya no está 'pendiente' y no cambia
        db.prepare(`UPDATE email_log SET status = 'fallido', next_attempt_at = NULL, error_class = 'temporal',
            error_code = 'sin_intento', updated_at = ?1
          WHERE kind = 'recuperacion' AND status = 'pendiente' AND attempts = 0 AND content_sealed_at IS NOT NULL
            AND created_at <= ?2`).bind(now, iso(at - ABANDONED_RECOVERY_MINUTES * 60_000)),
        // Reenvíos (etapa E3): tampoco se reintentan solos. Uno trabado en 'enviando' con la reserva vencida
        // queda incierto; uno que nunca se tomó, fallido sin intento. Los SET leen los valores anteriores
        db.prepare(`UPDATE email_log SET status = 'fallido', lease_id = NULL, lease_until = NULL, next_attempt_at = NULL,
            error_class = CASE WHEN status = 'enviando' THEN 'incierto' ELSE 'temporal' END,
            error_code = CASE WHEN status = 'enviando' THEN 'reserva_vencida' ELSE 'sin_intento' END, updated_at = ?1
          WHERE kind = 'reenvio' AND ((status = 'enviando' AND lease_until <= ?1)
            OR (status = 'pendiente' AND attempts = 0 AND content_sealed_at IS NOT NULL AND created_at <= ?2))`)
          .bind(now, iso(at - ABANDONED_RECOVERY_MINUTES * 60_000)),
        db.prepare(`SELECT o.id FROM orders o JOIN email_settings s ON s.id = 1
          WHERE o.paid_at IS NOT NULL AND datetime(o.paid_at) >= datetime(s.access_emails_since) AND ${ENTITLED}
            AND NOT EXISTS (SELECT 1 FROM email_log e WHERE e.kind = 'acceso' AND e.order_id = o.id)
          ORDER BY o.paid_at, o.id LIMIT ?1`).bind(sweep),
      ]);
      summary.closed = closed.meta?.changes ?? 0;
      summary.abandoned = abandoned.meta?.changes ?? 0;
      summary.resends = resends.meta?.changes ?? 0;

      // 2. Crear los envíos que faltan
      for (const { id } of pending.results ?? []) {
        if (!canStart(CREATE_CALLS + SELECT_CALLS)) break work;
        try {
          if ((await createAccessSend(db, id, clock())).created) summary.created += 1;
        } catch (failure) {
          if (failure instanceof BudgetExceeded) throw failure;
          failed('crear envío', failure);
        }
      }

      // 3. Intentos vencidos, del más atrasado al más reciente
      if (!canStart(SELECT_CALLS + SEND_CALLS)) break work;
      // Solo los que entran en el presupuesto que queda; si se llenó ese tope, puede haber más vencidos
      const cap = Math.floor((limit - summary.calls - SELECT_CALLS) / SEND_CALLS);
      // Solo emails de acceso: las recuperaciones no se reintentan y su dirección no está en la base
      const due = await db.prepare(`SELECT id FROM email_log WHERE kind = 'acceso' AND ${CLAIMABLE} ORDER BY next_attempt_at, created_at LIMIT ?2`)
        .bind(iso(clock()), cap)
        .all<{ id: string }>();
      if ((due.results ?? []).length === cap) summary.stopped = 'presupuesto';
      for (const { id } of due.results ?? []) {
        if (!canStart(SEND_CALLS)) break work;
        try {
          const result = await attemptSend(db, config, id, { now: clock });
          if (result.result === 'no_reservado' || result.result === 'sin_configuracion') continue;
          summary.attempts += 1;
          if (result.result === 'enviado') summary.sent += 1;
          else if (result.result === 'fallido') summary.failed += 1;
          else summary.other += 1;
          if ('pause' in result && result.pause) { summary.stopped = 'pausa'; break work; }
        } catch (failure) {
          if (failure instanceof BudgetExceeded) throw failure;
          failed('envío', failure);
        }
      }
    }
  } catch (failure) {
    if (!(failure instanceof BudgetExceeded)) throw failure;
    summary.stopped = 'presupuesto';
  } finally {
    console.log(JSON.stringify({ emails: { ...summary, errors: summary.errors.slice(0, 20) } }));
  }
  return summary;
}
