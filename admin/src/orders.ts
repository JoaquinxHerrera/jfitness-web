// Rutas del panel mínimo (MVP, etapas E2 a E4). Todas pasan antes por index.ts: modo (local o Access),
// sesión y, en las escrituras, origen, tamaño y CSRF. Cada acción queda en la auditoría con el email de la
// sesión, y redirige con 303 a un aviso de texto fijo (nunca se muestra lo que venga en la dirección).
import { emailConfig } from '../../src/lib/email.ts';
import { mercadoPagoConfig, PAYMENT_ID } from '../../src/lib/mercadopago.ts';
import { audit } from './auth.ts';
import { emailsPage, NOTICES, notificationsPage, orderPage, ordersPage, reviewPage } from './order-views.ts';
import {
  failedNotifications, listOrders, ORDER_ID, orderDetail, resendAccess, restituteChargeback, reviewPayments, revokeOrderAccess, setItemBlocked, unsentEmails,
} from './orders-data.ts';
import type { Route } from './types.ts';

const page = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const notFound = () => Response.json({ error: 'No encontrado' }, { status: 404 });
const back = (orderId: string, code: string) =>
  new Response(null, { status: 303, headers: { location: `/orders/${orderId}${NOTICES[code] ? `?aviso=${code}` : ''}` } });
const confirmed = (form: FormData | null) => String(form?.get('confirmar') ?? '') === 'si';
const field = (form: FormData | null, name: string) => String(form?.get(name) ?? '');

export const orderRoutes: Route[] = [
  // E2: lecturas
  {
    method: 'GET',
    path: '/orders',
    handler: async ({ env, url, session, nonce }) => {
      const { filter, orders } = await listOrders(env.DB, url.searchParams.get('estado') ?? '');
      return page(ordersPage(nonce, session.csrfToken, orders, filter));
    },
  },
  {
    method: 'GET',
    path: '/orders/:id',
    handler: async ({ env, url, session, nonce, params }) => {
      const detail = await orderDetail(env.DB, params.id);
      if (!detail) return notFound();
      return page(orderPage(nonce, session.csrfToken, detail, url.searchParams.get('aviso') ?? ''));
    },
  },
  {
    method: 'GET',
    path: '/review',
    handler: async ({ env, session, nonce }) => page(reviewPage(nonce, session.csrfToken, (await reviewPayments(env.DB)).results)),
  },
  {
    method: 'GET',
    path: '/notifications',
    handler: async ({ env, session, nonce }) => page(notificationsPage(nonce, session.csrfToken, (await failedNotifications(env.DB)).results)),
  },
  {
    method: 'GET',
    path: '/emails',
    handler: async ({ env, session, nonce }) => page(emailsPage(nonce, session.csrfToken, (await unsentEmails(env.DB)).results)),
  },

  // E3: acciones de acceso
  {
    method: 'POST',
    path: '/orders/:id/resend',
    orders: true,
    handler: async ({ env, session, params }) => {
      if (!ORDER_ID.test(params.id)) return notFound();
      const outcome = await resendAccess(env.DB, emailConfig(env), params.id);
      const code = outcome.ok ? `reenvio-${NOTICES[`reenvio-${outcome.result}`] ? outcome.result : 'otro'}` : `reenvio-${outcome.error}`;
      await audit(env, session.email, 'reenvio_acceso', `${params.id} ${outcome.ok ? outcome.result : outcome.error}`);
      return back(params.id, code);
    },
  },
  {
    method: 'POST',
    path: '/orders/:id/revoke',
    orders: true,
    handler: async ({ env, session, params, form }) => {
      if (!ORDER_ID.test(params.id)) return notFound();
      if (!confirmed(form)) return back(params.id, 'confirmar');
      const version = await revokeOrderAccess(env.DB, params.id);
      if (version === null) return notFound();
      await audit(env, session.email, 'acceso_revocado', `${params.id} v${version}`);
      return back(params.id, 'revocado');
    },
  },
  ...(['block', 'unblock'] as const).map((action): Route => ({
    method: 'POST',
    path: `/orders/:id/items/:item/${action}`,
    orders: true,
    handler: async ({ env, session, params }) => {
      if (!ORDER_ID.test(params.id)) return notFound();
      const changed = await setItemBlocked(env.DB, params.id, params.item, action === 'block');
      if (changed) await audit(env, session.email, action === 'block' ? 'item_bloqueado' : 'item_desbloqueado', `${params.id} ${params.item}`);
      return back(params.id, changed ? (action === 'block' ? 'item-bloqueado' : 'item-desbloqueado') : 'item-sin-cambios');
    },
  })),

  // E4: restitución por contracargo resuelto a favor
  {
    method: 'POST',
    path: '/orders/:id/payments/:payment/restitute',
    orders: true,
    handler: async ({ env, session, params, form }) => {
      if (!ORDER_ID.test(params.id)) return notFound();
      if (!confirmed(form)) return back(params.id, 'confirmar');
      const outcome = await restituteChargeback(env.DB, mercadoPagoConfig(env), {
        orderId: params.id, paymentId: params.payment, actor: session.email, reason: field(form, 'motivo'), evidence: field(form, 'evidencia'),
      });
      // El motivo y la evidencia quedan en el evento del pago; la auditoría guarda solo el resultado
      const payment = PAYMENT_ID.test(params.payment) ? params.payment : 'invalido';
      await audit(env, session.email, 'restitucion_contracargo', `${params.id} ${payment} ${outcome.ok ? 'hecha' : outcome.error}`);
      return back(params.id, outcome.ok ? 'restitucion-hecha' : `restitucion-${outcome.error}`);
    },
  },
];
