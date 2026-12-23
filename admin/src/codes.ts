// Códigos de descuento (migración 0013): lista, alta y desactivación. Un código no se borra ni se edita:
// los pedidos guardan cuál usaron, y así cada venta sigue apuntando a un código que existe. Para cambiar
// el porcentaje se desactiva y se crea otro con otro nombre.
// Junto a cada código, cuántos pedidos pagados lo usaron (y cuántos siguen pendientes).
// No toca pedidos ni pagos: funciona también en la operación local (no lleva la marca `orders`).
import { audit } from './auth.ts';
import { escapeHtml, panelPage } from './views.ts';
import type { RequestContext, Route } from './types.ts';

const CODE = /^[A-Z0-9]{3,20}$/;
const PERCENT = /^\d{1,2}$/;

interface CodeRow { code: string; percent: number; active: number; created_at: string; updated_at: string; paid: number; pending: number }

export async function listCodes(db: D1Database) {
  const { results } = await db.prepare(`SELECT c.code, c.percent, c.active, c.created_at, c.updated_at,
      (SELECT COUNT(*) FROM orders o WHERE o.discount_code = c.code AND o.status = 'paid') AS paid,
      (SELECT COUNT(*) FROM orders o WHERE o.discount_code = c.code AND o.status = 'pending') AS pending
    FROM discount_codes c ORDER BY c.active DESC, c.created_at DESC`).all<CodeRow>();
  return results ?? [];
}

const DONE: Record<string, string> = { creado: 'Código creado.', desactivado: 'Código desactivado.' };

export const codesPage = (nonce: string, csrf: string, rows: CodeRow[], { errors = [] as string[], done = '', code = '', percent = '' } = {}) =>
  panelPage('Códigos', nonce, csrf, '/codes', `<h1>Códigos de descuento</h1>
<p>El porcentaje se descuenta del precio que se cobra ese día (con la promo, si hay una), en todos los productos, con Mercado Pago y con PayPal. Sin vencimiento ni límite de usos. Un código desactivado deja de aceptarse en el carrito; no se puede volver a activar ni borrar.</p>
${DONE[done] ? `<p role="status">${DONE[done]}</p>` : ''}
${errors.length ? `<ul class="error" role="alert">${errors.map((error) => `<li>${escapeHtml(error)}</li>`).join('')}</ul>` : ''}
<div class="table-scroll"><table data-list="codigos"><thead><tr><th>Código</th><th>Descuento</th><th>Estado</th><th>Ventas pagadas</th><th>Pendientes</th><th>Creado</th><th></th></tr></thead>
<tbody>${rows.length ? rows.map((row) => `<tr>
<td><span class="code">${escapeHtml(row.code)}</span></td>
<td>${Number(row.percent)}%</td>
<td>${row.active ? 'Activo' : `Desactivado (${escapeHtml(row.updated_at)})`}</td>
<td>${Number(row.paid)}</td>
<td>${Number(row.pending)}</td>
<td>${escapeHtml(row.created_at)}</td>
<td>${row.active ? `<form method="post" action="/codes/${encodeURIComponent(row.code)}/deactivate"><input type="hidden" name="csrf" value="${csrf}"><label>Escribí el código para confirmar<input name="confirm" autocomplete="off" required></label><button type="submit">Desactivar</button></form>` : ''}</td>
</tr>`).join('') : '<tr><td colspan="7">No hay códigos.</td></tr>'}</tbody></table></div>
<h2>Nuevo código</h2>
<form method="post" action="/codes">
<input type="hidden" name="csrf" value="${csrf}">
<label>Código (3 a 20 letras o números, sin espacios)<input name="code" maxlength="20" autocomplete="off" required value="${escapeHtml(code)}"></label>
<label>Descuento (% entre 1 y 90)<input name="percent" inputmode="numeric" maxlength="2" required value="${escapeHtml(percent)}"></label>
<button type="submit">Crear código</button>
</form>`);

const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
const redirect = (location: string) => new Response(null, { status: 303, headers: { location } });

async function showCodes({ env, session, nonce, url }: RequestContext) {
  return html(codesPage(nonce, session.csrfToken, await listCodes(env.DB), { done: url.searchParams.get('hecho') ?? '' }));
}

async function createCode({ env, session, nonce, form }: RequestContext) {
  const code = String(form?.get('code') ?? '').trim().toUpperCase();
  const percentText = String(form?.get('percent') ?? '').trim();
  const percent = Number(percentText);
  const errors = [];
  if (!CODE.test(code)) errors.push('El código lleva de 3 a 20 letras (sin ñ ni acentos) o números, sin espacios.');
  if (!PERCENT.test(percentText) || percent < 1 || percent > 90) errors.push('El descuento es un número entero entre 1 y 90.');
  if (!errors.length) {
    const { meta } = await env.DB.prepare('INSERT INTO discount_codes (code, percent) VALUES (?, ?) ON CONFLICT (code) DO NOTHING').bind(code, percent).run();
    if (meta.changes === 1) {
      await audit(env, session.email, 'codigo_creado', `${code} ${percent}%`);
      return redirect('/codes?hecho=creado');
    }
    errors.push('Ya existe un código con ese nombre (activo o desactivado).');
    return html(codesPage(nonce, session.csrfToken, await listCodes(env.DB), { errors, code, percent: percentText }), 409);
  }
  return html(codesPage(nonce, session.csrfToken, await listCodes(env.DB), { errors, code: code.slice(0, 20), percent: percentText.slice(0, 2) }), 422);
}

async function deactivateCode({ env, session, nonce, params, form }: RequestContext) {
  const code = decodeURIComponent(params.code);
  const rows = await listCodes(env.DB);
  if (!CODE.test(code) || !rows.some((row) => row.code === code)) return html(codesPage(nonce, session.csrfToken, rows, { errors: ['Ese código no existe.'] }), 404);
  if (String(form?.get('confirm') ?? '').trim().toUpperCase() !== code) {
    return html(codesPage(nonce, session.csrfToken, rows, { errors: [`Para desactivar ${code}, escribí el código en la casilla de confirmación.`] }), 422);
  }
  const { meta } = await env.DB.prepare("UPDATE discount_codes SET active = 0, updated_at = datetime('now') WHERE code = ? AND active = 1").bind(code).run();
  if (meta.changes !== 1) return html(codesPage(nonce, session.csrfToken, rows, { errors: ['Ese código ya estaba desactivado.'] }), 409);
  await audit(env, session.email, 'codigo_desactivado', code);
  return redirect('/codes?hecho=desactivado');
}

export const codeRoutes: Route[] = [
  { method: 'GET', path: '/codes', handler: showCodes },
  { method: 'POST', path: '/codes', handler: createCode },
  { method: 'POST', path: '/codes/:code/deactivate', handler: deactivateCode },
];
