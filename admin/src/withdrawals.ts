// Solicitudes del botón de arrepentimiento (migración 0010): vista de solo lectura. Sin acciones: no
// aprueba, no rechaza, no revoca ni pide reintegros; todo eso se hace a mano (Mercado Pago y el detalle
// del pedido). Por eso funciona también en la operación local (no lleva la marca `orders`).
// Muestra, junto a cada solicitud, los pedidos con el mismo email: estado, fecha de pago y descargas,
// para revisar si la descarga empezó. El contador es un dato para revisar, no una decisión.
import { argentinaTime } from '../../src/lib/withdrawal.ts';
import { escapeHtml, panelPage } from './views.ts';
import type { Route } from './types.ts';

export const WITHDRAWAL_LIST_LIMIT = 100;

const EMAIL_LABELS: Record<string, string> = {
  pendiente: 'Pendiente (sin confirmar): si pasaron más de unos minutos, responder a mano',
  enviado: 'Enviado',
  fallido: 'Falló: responder a mano',
  limitado: 'No enviado por límite: responder a mano',
  sin_configuracion: 'No enviado (email sin configurar): responder a mano',
};
const ORDER_LABELS: Record<string, string> = {
  pending: 'Pendiente', paid: 'Pagado', disputed: 'En disputa', charged_back: 'Contracargo', refunded: 'Devuelto',
};

interface WithdrawalRow {
  code: string; email: string; operation: string | null; created_at: string; email_status: string; email_error: string | null;
}
interface MatchRow { email: string; id: string; status: string; paid_at: string | null; downloads: number; last_download_at: string | null }

export async function listWithdrawals(db: D1Database) {
  const [requests, orders] = await db.batch<any>([
    db.prepare(`SELECT code, email, operation, created_at, email_status, email_error FROM withdrawal_requests
      ORDER BY created_at DESC LIMIT ?1`).bind(WITHDRAWAL_LIST_LIMIT),
    // Pedidos de los emails listados, con el total de descargas de sus ítems
    db.prepare(`SELECT o.buyer_email AS email, o.id, o.status, o.paid_at,
        COALESCE((SELECT sum(download_count) FROM order_items WHERE order_id = o.id), 0) AS downloads,
        (SELECT max(last_download_at) FROM order_items WHERE order_id = o.id) AS last_download_at
      FROM orders o
      WHERE o.buyer_email IN (SELECT email FROM (SELECT email FROM withdrawal_requests ORDER BY created_at DESC LIMIT ?1))
      ORDER BY o.created_at DESC`).bind(WITHDRAWAL_LIST_LIMIT),
  ]);
  const byEmail = new Map<string, MatchRow[]>();
  for (const order of (orders.results ?? []) as MatchRow[]) byEmail.set(order.email, [...(byEmail.get(order.email) ?? []), order]);
  return ((requests.results ?? []) as WithdrawalRow[]).map((request) => ({ ...request, orders: byEmail.get(request.email) ?? [] }));
}

const text = (value: unknown) => escapeHtml(value === null || value === undefined || value === '' ? '—' : String(value));
// Email con cortes posibles después de "@" y de cada punto (el texto ya escapado no tiene ninguno de
// los dos dentro de una entidad), para que una dirección larga no ensanche la tabla
const breakable = (email: string) => escapeHtml(email).replace(/([@.])/g, '$1<wbr>');
// Fechas en hora argentina ("05/12/2026, 11:43"). Acepta ISO UTC o el formato de datetime('now') de
// SQLite ('AAAA-MM-DD HH:MM:SS', también UTC); si no se puede leer, muestra el valor tal cual
const local = (value: string | null) => {
  if (!value) return '—';
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  return Number.isNaN(Date.parse(iso)) ? escapeHtml(value) : `<span class="nowrap">${escapeHtml(argentinaTime(iso))}</span>`;
};

const ordersCell = (orders: MatchRow[]) => orders.length
  ? `<ul class="missing">${orders.map((order) => `<li><a href="/orders/${escapeHtml(order.id)}">${escapeHtml(order.id.slice(0, 8))}…</a>
 ${escapeHtml(ORDER_LABELS[order.status] ?? order.status)}, pagado ${local(order.paid_at)},
 ${Number(order.downloads) === 0 ? 'sin descargas' : `${Number(order.downloads)} descarga${Number(order.downloads) === 1 ? '' : 's'} (última ${local(order.last_download_at)})`}</li>`).join('')}</ul>`
  : 'Sin pedidos con ese email';

export const withdrawalsPage = (nonce: string, csrf: string, rows: Awaited<ReturnType<typeof listWithdrawals>>) =>
  panelPage('Arrepentimientos', nonce, csrf, '/withdrawals', `<h1>Solicitudes de arrepentimiento</h1>
<p>Solo lectura. Plazos: la persona tiene que tener su código dentro de las 24 horas (si el email no salió, escribile a mano con el código) y la solicitud completa se resuelve dentro de los 5 días hábiles. El reintegro se hace a mano en Mercado Pago; el contador de descargas es un dato para revisar, no un motivo de rechazo automático. Las solicitudes que llegan por email o WhatsApp se registran con el formulario público /arrepentimiento. Procedimiento completo: docs/PROCEDIMIENTO-ARREPENTIMIENTO.md.</p>
<div class="table-scroll"><table class="stack" data-list="arrepentimientos"><thead><tr><th>Código</th><th>Recibida (hora argentina)</th><th>Email</th><th>Operación</th><th>Email con el código</th><th>Pedidos con ese email</th></tr></thead>
<tbody>${rows.length ? rows.map((row) => `<tr>
<td><span class="code nowrap">${escapeHtml(row.code)}</span></td>
<td>${local(row.created_at)}</td>
<td class="email-col">${breakable(row.email)}</td>
<td class="wrap-any">${text(row.operation)}</td>
<td class="state-col">${escapeHtml(EMAIL_LABELS[row.email_status] ?? row.email_status)}${row.email_error ? ` (${escapeHtml(row.email_error)})` : ''}</td>
<td>${ordersCell(row.orders)}</td>
</tr>`).join('') : '<tr><td colspan="6">No hay solicitudes.</td></tr>'}</tbody></table></div>
<p>Se muestran las últimas ${WITHDRAWAL_LIST_LIMIT}.</p>`);

export const withdrawalRoutes: Route[] = [
  {
    method: 'GET',
    path: '/withdrawals',
    handler: async ({ env, session, nonce }) =>
      new Response(withdrawalsPage(nonce, session.csrfToken, await listWithdrawals(env.DB)), { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  },
];
