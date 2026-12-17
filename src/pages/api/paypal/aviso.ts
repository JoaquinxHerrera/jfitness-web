// Avisos (webhooks) de PayPal. La lógica está en src/lib/paypal-payments.ts; acá solo se arma la
// respuesta, sin cuerpo y sin datos del pago. Firma verificada con PayPal; sin ella, 401.
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { emailConfig, sendAccessEmail } from '../../../lib/email';
import { sendPurchase } from '../../../lib/ga4';
import { paypalConfig } from '../../../lib/paypal';
import { handlePaypalNotification } from '../../../lib/paypal-payments';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  // Igual que Mercado Pago: el mail de acceso aparte (waitUntil) y la compra a GA4 solo si este aviso
  // dejó el pedido pagado (una vez por pedido)
  const afterPaid = (orderId: string, paidNow: boolean) => {
    locals.cfContext?.waitUntil(sendAccessEmail(env.DB, emailConfig(env), orderId));
    if (paidNow) locals.cfContext?.waitUntil(sendPurchase(env.DB, env.GA4_API_SECRET, orderId));
  };
  const status = await handlePaypalNotification(env.DB, paypalConfig(env), request, afterPaid);
  return new Response(null, { status, headers: { 'cache-control': 'no-store' } });
};

export const ALL: APIRoute = () => new Response(null, { status: 404 });
