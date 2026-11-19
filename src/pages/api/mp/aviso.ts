// Avisos de Mercado Pago (MVP, etapa B): la preferencia los pide en notification_url. La lógica está en
// src/lib/notifications.ts; acá solo se arma la respuesta, sin cuerpo y sin datos del pago.
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { mercadoPagoConfig } from '../../../lib/mercadopago';
import { handleNotification } from '../../../lib/notifications';

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  const status = await handleNotification(env.DB, mercadoPagoConfig(env), env.MP_WEBHOOK_SECRET, request);
  return new Response(null, { status, headers: { 'cache-control': 'no-store' } });
};

// Cualquier otro método: no existe
export const ALL: APIRoute = () => new Response(null, { status: 404 });
