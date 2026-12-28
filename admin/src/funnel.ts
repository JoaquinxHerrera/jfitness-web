// Embudo (migración 0014): por día de Argentina y por producto, visitas a la ficha, agregados al
// carrito, pagos iniciados, completados, abandonados y en curso. Solo lectura.
// - Visitas y agregados: los contadores de funnel_counts (src/lib/funnel.ts), solo números.
// - Pagos: los pedidos y sus productos, contados por el día en que se inició el pago. Completado: llegó
//   a pagado alguna vez (paid_at), aunque después se haya devuelto. Abandonado: sin pagar y con el pago
//   ya vencido (24 h). En curso: sin pagar y todavía a tiempo.
// - Un combo cuenta como su propio producto, no se reparte entre los que incluye.
// No toca pedidos ni pagos: funciona también en la operación local (no lleva la marca `orders`).
import { escapeHtml, panelPage } from './views.ts';
import type { RequestContext, Route } from './types.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 92;

// Día de Argentina (UTC-3), AAAA-MM-DD
export const argentinaDay = (now = Date.now()) => new Date(now - 3 * 3_600_000).toISOString().slice(0, 10);
const validDay = (value: string) => DAY.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const dayNumber = (value: string) => Date.parse(`${value}T00:00:00Z`) / DAY_MS;

export interface FunnelRow {
  day: string;
  productId: string;
  name: string;
  views: number;
  added: number;
  started: number;
  paid: number;
  abandoned: number;
  open: number;
}

export async function loadFunnel(db: D1Database, from: string, to: string): Promise<FunnelRow[]> {
  const [counts, payments, products] = await db.batch<any>([
    db.prepare('SELECT day, product_id, step, count FROM funnel_counts WHERE day BETWEEN ?1 AND ?2').bind(from, to),
    db.prepare(`SELECT date(o.created_at, '-3 hours') AS day, i.product_id,
        COUNT(*) AS started,
        SUM(o.paid_at IS NOT NULL) AS paid,
        SUM(o.paid_at IS NULL AND COALESCE(o.checkout_expires_at, o.created_at) <= datetime('now')) AS abandoned,
        SUM(o.paid_at IS NULL AND COALESCE(o.checkout_expires_at, o.created_at) > datetime('now')) AS open
      FROM orders o JOIN order_items i ON i.order_id = o.id
      WHERE date(o.created_at, '-3 hours') BETWEEN ?1 AND ?2
      GROUP BY 1, 2`).bind(from, to),
    db.prepare('SELECT id, name FROM products'),
  ]);
  const names = new Map<string, string>((products.results ?? []).map((row: any) => [row.id, String(row.name).split(' | ')[0].trim()]));
  const rows = new Map<string, FunnelRow>();
  const row = (day: string, productId: string) => {
    const key = `${day} ${productId}`;
    if (!rows.has(key)) rows.set(key, { day, productId, name: names.get(productId) ?? productId, views: 0, added: 0, started: 0, paid: 0, abandoned: 0, open: 0 });
    return rows.get(key)!;
  };
  for (const item of counts.results ?? []) row(item.day, item.product_id)[item.step === 'vista' ? 'views' : 'added'] += Number(item.count);
  for (const item of payments.results ?? []) {
    Object.assign(row(item.day, item.product_id), { started: Number(item.started), paid: Number(item.paid), abandoned: Number(item.abandoned), open: Number(item.open) });
  }
  return [...rows.values()].sort((a, b) => b.day.localeCompare(a.day) || a.name.localeCompare(b.name, 'es'));
}

// Porcentaje de un paso sobre el anterior; sin base, una raya
const rate = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—');
const cells = (row: Omit<FunnelRow, 'day' | 'productId' | 'name'>) => `<td class="n">${row.views}</td>
<td class="n">${row.added} <small>${rate(row.added, row.views)}</small></td>
<td class="n">${row.started} <small>${rate(row.started, row.added)}</small></td>
<td class="n">${row.paid} <small>${rate(row.paid, row.started)}</small></td>
<td class="n">${row.abandoned}</td>
<td class="n">${row.open}</td>`;

export const funnelPage = (nonce: string, csrf: string, rows: FunnelRow[], from: string, to: string, error = '') => {
  const total = rows.reduce((sum, row) => ({
    views: sum.views + row.views, added: sum.added + row.added, started: sum.started + row.started,
    paid: sum.paid + row.paid, abandoned: sum.abandoned + row.abandoned, open: sum.open + row.open,
  }), { views: 0, added: 0, started: 0, paid: 0, abandoned: 0, open: 0 });
  return panelPage('Embudo', nonce, csrf, '/embudo', `<h1>Embudo</h1>
<p>Por día de Argentina y por producto. Visitas: veces que se abrió la ficha (sin robots conocidos; si alguien recarga, cuenta dos veces). Agregados: veces que el producto entró al carrito. Visitas y agregados se cuentan desde que se publicó el embudo. Los pagos se cuentan por el día en que se iniciaron: completados son los que llegaron a pagarse, abandonados los que vencieron sin pagar (24 h) y en curso los que todavía pueden pagarse. Un combo cuenta como su propio producto. El porcentaje de cada paso es sobre el anterior.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
<form class="funnel-form" method="get" action="/embudo">
<label>Desde<input type="date" name="desde" value="${escapeHtml(from)}" required></label>
<label>Hasta<input type="date" name="hasta" value="${escapeHtml(to)}" required></label>
<button type="submit">Ver</button>
</form>
<div class="table-scroll"><table class="funnel" data-list="embudo"><thead><tr><th>Día</th><th>Producto</th><th class="n">Visitas</th><th class="n">Agregados</th><th class="n">Pagos iniciados</th><th class="n">Completados</th><th class="n">Abandonados</th><th class="n">En curso</th></tr></thead>
<tbody>${rows.length ? rows.map((row) => `<tr><td class="nowrap">${escapeHtml(row.day)}</td><td>${escapeHtml(row.name)}</td>${cells(row)}</tr>`).join('') : '<tr><td colspan="8">Sin movimiento en estas fechas.</td></tr>'}</tbody>
${rows.length ? `<tfoot><tr><th colspan="2">Total</th>${cells(total).replace(/<td/g, '<th').replace(/<\/td>/g, '</th>')}</tr></tfoot>` : ''}</table></div>`);
};

const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

async function showFunnel({ env, session, nonce, url }: RequestContext) {
  const to = argentinaDay();
  const from = argentinaDay(Date.now() - (DEFAULT_DAYS - 1) * DAY_MS);
  const asked = { from: url.searchParams.get('desde'), to: url.searchParams.get('hasta') };
  if (asked.from === null && asked.to === null) return html(funnelPage(nonce, session.csrfToken, await loadFunnel(env.DB, from, to), from, to));
  const range = { from: String(asked.from ?? ''), to: String(asked.to ?? '') };
  let error = '';
  if (!validDay(range.from) || !validDay(range.to)) error = 'Las fechas van como AAAA-MM-DD.';
  else if (range.from > range.to) error = 'La fecha "desde" es posterior a "hasta".';
  else if (dayNumber(range.to) - dayNumber(range.from) + 1 > MAX_DAYS) error = `Se pueden ver hasta ${MAX_DAYS} días juntos.`;
  if (error) return html(funnelPage(nonce, session.csrfToken, await loadFunnel(env.DB, from, to), from, to, error), 422);
  return html(funnelPage(nonce, session.csrfToken, await loadFunnel(env.DB, range.from, range.to), range.from, range.to));
}

export const funnelRoutes: Route[] = [{ method: 'GET', path: '/embudo', handler: showFunnel }];
