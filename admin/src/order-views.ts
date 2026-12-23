// Vistas del panel mínimo (MVP, etapas E2 a E4). Todo dato de la base se escapa. Las acciones van por POST
// con el token CSRF de la sesión; las que no se pueden deshacer piden confirmación explícita.
import { canRestitute, EVIDENCE_MAX, ORDER_STATES, REASON_MAX, REASON_MIN, type OrderRow } from './orders-data.ts';
import { escapeHtml, panelPage } from './views.ts';

const STATE_LABELS: Record<string, string> = {
  pending: 'Pendiente', paid: 'Pagado', disputed: 'En disputa', charged_back: 'Contracargo', refunded: 'Devuelto',
};
const KIND_LABELS: Record<string, string> = { acceso: 'Acceso', recuperacion: 'Recuperación', reenvio: 'Reenvío' };

const text = (value: unknown) => escapeHtml(value === null || value === undefined ? '—' : String(value));
const money = (cents: number, currency: string) => `${escapeHtml(currency)} ${(Number(cents) / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (id: string) => `${escapeHtml(id.slice(0, 8))}…`;
const state = (status: string) => `<span class="state${status === 'paid' ? ' published' : ''}">${escapeHtml(STATE_LABELS[status] ?? status)}</span>`;
const hidden = (csrf: string) => `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
const empty = (columns: number, message: string) => `<tr><td colspan="${columns}">${escapeHtml(message)}</td></tr>`;

// Avisos después de una acción (?aviso=…): solo textos fijos, nunca lo que venga en la dirección
export const NOTICES: Record<string, string> = {
  'reenvio-enviado': 'Acceso reenviado: el email salió.',
  'reenvio-fallido': 'El reenvío falló. Quedó registrado; podés volver a intentarlo más tarde.',
  'reenvio-incierto': 'El reenvío no se pudo confirmar. Quedó registrado; revisá el email antes de reenviar otra vez.',
  'reenvio-cancelado': 'El reenvío se canceló: el pedido ya no tiene derecho a descargar o cambió su acceso.',
  'reenvio-rechazado': 'El proveedor rechazó el reenvío.',
  'reenvio-otro': 'El reenvío quedó registrado con un resultado distinto de enviado.',
  'reenvio-sin_configuracion': 'El email no está configurado: no se reenvió nada.',
  'reenvio-sin_derecho_o_en_curso': 'No se reenvió: el pedido no tiene derecho a descargar o ya hay un reenvío en curso.',
  revocado: 'Acceso revocado: los enlaces anteriores de este pedido dejaron de valer.',
  'item-bloqueado': 'Ítem bloqueado: ya no se puede descargar.',
  'item-desbloqueado': 'Ítem desbloqueado.',
  'item-sin-cambios': 'El ítem no cambió.',
  confirmar: 'Para esa acción tenés que marcar la confirmación.',
  'restitucion-hecha': 'Restitución registrada: el pago cuenta como vigente mientras siga en contracargo con el mismo detalle.',
  'restitucion-datos': 'Revisá el motivo (10 a 500 caracteres) y la referencia de la evidencia (hasta 200).',
  'restitucion-sin_configuracion': 'Mercado Pago no está configurado: no se puede volver a consultar el pago.',
  'restitucion-no_aplica': 'La restitución no aplica a ese pago.',
  'restitucion-pago_inexistente': 'Mercado Pago no encontró el pago: no se restituyó nada.',
  'restitucion-otro_pedido': 'El pago es de otro pedido: no se restituyó nada.',
  'restitucion-ya_no_contracargo': 'El pago ya no está en contracargo: se actualizó y la restitución se canceló.',
  'restitucion-rechazada_por_la_base': 'La base rechazó la restitución: no se cambió nada.',
};
const notice = (code: string) => (NOTICES[code] ? `<p class="saved" role="status">${escapeHtml(NOTICES[code])}</p>` : '');

const orderRow = (order: OrderRow) => `<tr>
<td><a href="/orders/${escapeHtml(order.id)}">${short(order.id)}</a></td>
<td>${state(order.status)}</td>
<td>${money(order.total_cents, order.currency)}</td>
<td>${text(order.created_at)}</td>
<td>${text(order.paid_at)}</td>
<td>${order.review ? `${order.review} en revisión` : '—'}</td>
<td>${text(order.email_status)}</td>
</tr>`;

export const ordersPage = (nonce: string, csrf: string, orders: OrderRow[], filter: string) => {
  const link = (value: string, label: string) => `<a href="/orders${value ? `?estado=${value}` : ''}"${value === filter ? ' aria-current="page"' : ''}>${label}</a>`;
  return panelPage('Pedidos', nonce, csrf, '/orders', `<h1>Pedidos</h1>
<nav class="filters" aria-label="Estado">${link('', 'Todos')}${ORDER_STATES.map((value) => link(value, STATE_LABELS[value])).join('')}</nav>
<table data-list="pedidos"><thead><tr><th>Pedido</th><th>Estado</th><th>Total</th><th>Creado</th><th>Pagado</th><th>Revisión</th><th>Email de acceso</th></tr></thead>
<tbody>${orders.length ? orders.map(orderRow).join('') : empty(7, 'No hay pedidos.')}</tbody></table>
<p>Se muestran los últimos 50.</p>`);
};

function paymentSection(order: any, payments: any[], csrf: string) {
  const rows = payments.map((payment) => `<tr>
<td>${text(payment.payment_id)}</td><td>${text(payment.status)}</td><td>${text(payment.status_detail)}</td>
<td>${money(payment.amount_cents, payment.currency)}${payment.refunded_cents ? ` (devuelto ${money(payment.refunded_cents, payment.currency)})` : ''}</td>
<td>${Number(payment.valid) === 1 ? 'Válido' : `No válido: ${text(payment.validation_error)}`}</td>
<td>${Number(payment.needs_review) === 1 ? text(payment.review_reason) : '—'}</td>
<td>${payment.chargeback_restitution_event_id ? 'Restituido' : '—'}</td>
</tr>`).join('');
  const forms = payments.filter(canRestitute).map((payment) => `<form class="confirm" method="post" action="/orders/${escapeHtml(order.id)}/payments/${escapeHtml(payment.payment_id)}/restitute" data-action="restituir">
<h3>Restituir el acceso del pago ${text(payment.payment_id)}</h3>
<p>Solo si el contracargo se resolvió a favor y lo verificaste. El pago cuenta como vigente mientras siga en contracargo con el mismo detalle; no se puede deshacer.</p>
${hidden(csrf)}
<label>Motivo<textarea name="motivo" minlength="${REASON_MIN}" maxlength="${REASON_MAX}" required></textarea></label>
<label>Referencia de la evidencia (número del caso y dónde se revisó su resolución, sin datos del comprador)<input name="evidencia" maxlength="${EVIDENCE_MAX}" required></label>
<label class="check"><input type="checkbox" name="confirmar" value="si" required> Confirmo que verifiqué la resolución a favor</label>
<div class="actions"><button type="submit">Restituir</button></div>
</form>`).join('');
  return `<section class="status"><h2>Pagos</h2>
<table data-list="pagos"><thead><tr><th>Pago</th><th>Estado</th><th>Detalle</th><th>Importe</th><th>Validez</th><th>Revisión</th><th>Restitución</th></tr></thead>
<tbody>${rows || empty(7, 'Sin pagos.')}</tbody></table>${forms}</section>`;
}

function itemSection(order: any, items: any[], csrf: string) {
  const rows = items.map((item) => {
    const action = Number(item.blocked) === 1 ? 'unblock' : 'block';
    return `<tr>
<td>${text(item.product_name)}</td><td>${money(item.unit_price_cents, order.currency)}</td>
<td>${Number(item.blocked) === 1 ? 'Bloqueado' : 'Disponible'}</td><td>${text(item.download_count)}</td><td>${text(item.last_download_at)}</td>
<td><form method="post" action="/orders/${escapeHtml(order.id)}/items/${escapeHtml(item.id)}/${action}">${hidden(csrf)}<button type="submit" class="button secondary">${action === 'block' ? 'Bloquear' : 'Desbloquear'}</button></form></td>
</tr>`;
  }).join('');
  return `<section class="status"><h2>Ítems</h2>
<table data-list="items"><thead><tr><th>Producto</th><th>Precio</th><th>Descarga</th><th>Descargas</th><th>Última</th><th></th></tr></thead>
<tbody>${rows || empty(6, 'Sin ítems.')}</tbody></table></section>`;
}

function accessSection(order: any, csrf: string) {
  return `<section class="status"><h2>Acceso</h2>
<p>Versión del acceso: ${text(order.access_version)}. ${Number(order.entitled) === 1 ? 'El pedido tiene derecho a descargar.' : 'El pedido no tiene derecho a descargar.'}</p>
<div class="actions">
<form method="post" action="/orders/${escapeHtml(order.id)}/resend" data-action="reenviar">${hidden(csrf)}<button type="submit"${Number(order.entitled) === 1 ? '' : ' disabled'}>Reenviar el acceso</button></form>
</div>
<form class="confirm" method="post" action="/orders/${escapeHtml(order.id)}/revoke" data-action="revocar">
${hidden(csrf)}
<p>Revocar invalida todos los enlaces y credenciales anteriores de este pedido. No se puede deshacer; después podés reenviar un enlace nuevo.</p>
<label class="check"><input type="checkbox" name="confirmar" value="si" required> Confirmo que quiero revocar el acceso</label>
<div class="actions"><button type="submit">Revocar el acceso</button></div>
</form></section>`;
}

const sendRows = (sends: any[]) => sends.map((send) => `<tr><td>${text(KIND_LABELS[send.kind] ?? send.kind)}</td><td>${text(send.status)}</td>
<td>${text(send.attempts)}</td><td>${text(send.error_class)}${send.error_code ? ` (${text(send.error_code)})` : ''}</td><td>${text(send.created_at)}</td><td>${text(send.sent_at)}</td></tr>`).join('');

const eventRows = (events: any[]) => events.map((event) => `<tr><td>${text(event.received_at)}</td><td>${text(event.kind)}</td><td>${text(event.source)}</td>
<td>${text(event.mp_payment_id)}</td><td>${text(event.status)}${event.status_detail ? ` / ${text(event.status_detail)}` : ''}</td>
<td>${event.actor ? `${text(event.actor)}: ${text(event.reason)} (${text(event.evidence_ref)})` : '—'}</td></tr>`).join('');

export const orderPage = (nonce: string, csrf: string, detail: { order: any; items: any[]; payments: any[]; sends: any[]; events: any[] }, code: string) => {
  const { order } = detail;
  return panelPage(`Pedido ${order.id.slice(0, 8)}`, nonce, csrf, '/orders', `<div class="heading"><h1>Pedido ${short(order.id)}</h1>${state(order.status)}</div>
${notice(code)}
<p>Email del comprador: ${text(order.buyer_email)} · Total: ${money(order.total_cents, order.currency)}${order.discount_code ? ` (código ${escapeHtml(order.discount_code)}, −${Number(order.discount_percent)}%)` : ''} · Creado: ${text(order.created_at)} · Pagado: ${text(order.paid_at)}</p>
<p>Número completo: <code>${escapeHtml(order.id)}</code></p>
${accessSection(order, csrf)}
${itemSection(order, detail.items, csrf)}
${paymentSection(order, detail.payments, csrf)}
<section class="status"><h2>Emails</h2>
<table data-list="emails"><thead><tr><th>Tipo</th><th>Estado</th><th>Intentos</th><th>Error</th><th>Creado</th><th>Enviado</th></tr></thead>
<tbody>${sendRows(detail.sends) || empty(6, 'Sin envíos.')}</tbody></table></section>
<section class="status"><h2>Historial de pagos</h2>
<table data-list="eventos"><thead><tr><th>Fecha</th><th>Tipo</th><th>Origen</th><th>Pago</th><th>Estado</th><th>Acción manual</th></tr></thead>
<tbody>${eventRows(detail.events) || empty(6, 'Sin eventos.')}</tbody></table></section>`);
};

export const reviewPage = (nonce: string, csrf: string, payments: any[]) => panelPage('Pagos en revisión', nonce, csrf, '/review', `<h1>Pagos en revisión</h1>
<p>Es solo una marca para mirar el caso: nunca cambia el acceso.</p>
<table data-list="revision"><thead><tr><th>Pago</th><th>Pedido</th><th>Estado</th><th>Importe</th><th>Validez</th><th>Motivo</th><th>Actualizado</th></tr></thead>
<tbody>${payments.length ? payments.map((payment) => `<tr><td>${text(payment.payment_id)}</td><td><a href="/orders/${escapeHtml(payment.order_id)}">${short(payment.order_id)}</a></td>
<td>${text(payment.status)}${payment.status_detail ? ` / ${text(payment.status_detail)}` : ''}</td><td>${money(payment.amount_cents, payment.currency)}</td>
<td>${Number(payment.valid) === 1 ? 'Válido' : 'No válido'}</td><td>${text(payment.review_reason)}</td><td>${text(payment.updated_at)}</td></tr>`).join('') : empty(7, 'No hay pagos en revisión.')}</tbody></table>`);

export const notificationsPage = (nonce: string, csrf: string, notifications: any[]) => panelPage('Avisos fallidos', nonce, csrf, '/notifications', `<h1>Avisos fallidos</h1>
<p>Avisos y pagos encontrados por el Cron que llevan 3 intentos o más sin procesarse. El Cron los sigue reintentando.</p>
<table data-list="avisos"><thead><tr><th>Entrada</th><th>Origen</th><th>Pago</th><th>Intentos</th><th>Último error</th><th>Recibido</th><th>Próximo intento</th></tr></thead>
<tbody>${notifications.length ? notifications.map((item) => `<tr><td>${text(item.id)}</td><td>${text(item.source)}</td><td>${text(item.payment_id)}</td>
<td>${text(item.attempts)}</td><td>${text(item.last_error)}</td><td>${text(item.received_at)}</td><td>${text(item.next_check_at)}</td></tr>`).join('') : empty(7, 'No hay avisos fallidos.')}</tbody></table>`);

export const emailsPage = (nonce: string, csrf: string, sends: any[]) => panelPage('Emails no enviados', nonce, csrf, '/emails', `<h1>Emails no enviados</h1>
<p>Envíos fallidos, agotados, rechazados, cancelados u omitidos por cupo. Para reenviar el acceso, abrí el pedido.</p>
<table data-list="no-enviados"><thead><tr><th>Tipo</th><th>Pedido</th><th>Estado</th><th>Intentos</th><th>Error</th><th>Creado</th><th>Actualizado</th></tr></thead>
<tbody>${sends.length ? sends.map((send) => `<tr><td>${text(KIND_LABELS[send.kind] ?? send.kind)}</td>
<td>${send.order_id ? `<a href="/orders/${escapeHtml(send.order_id)}">${short(send.order_id)}</a>` : 'Varios (recuperación)'}</td>
<td>${text(send.status)}</td><td>${text(send.attempts)}</td><td>${text(send.error_class)}${send.error_code ? ` (${text(send.error_code)})` : ''}</td>
<td>${text(send.created_at)}</td><td>${text(send.updated_at)}</td></tr>`).join('') : empty(7, 'No hay emails sin enviar.')}</tbody></table>`);
