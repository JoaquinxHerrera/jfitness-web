// Mercado Pago Checkout Pro: crea la preferencia de pago de un pedido ya registrado. Sin SDK: una
// llamada a la API con fetch. El access token solo viaja en el encabezado Authorization y nunca se
// registra ni se muestra. Confirmar el pago (avisos y consulta del pago) es del paso 12.
import type { CheckoutOrder } from './orders';

const DEFAULT_API = 'https://api.mercadopago.com';
// Solo las pruebas cambian la API, y solo hacia un servidor local: el token nunca sale a otro sitio
const LOCAL_API = /^http:\/\/127\.0\.0\.1:\d{2,5}$/;
// Mercado Pago descarta las direcciones de retorno que no son https
const SITE_URL = /^https:\/\/[a-z0-9.-]+(:\d+)?$/i;
// El comprador solo se redirige a Mercado Pago
const CHECKOUT_URL = /^https:\/\/([a-z0-9-]+\.)*mercadopago\.com(\.[a-z]{2})?\//i;
const TIMEOUT_MS = 10_000;

export interface MercadoPagoConfig {
  token: string;
  api: string;
  siteUrl: string | null;
}

export class MercadoPagoError extends Error {}

export function mercadoPagoConfig(env: { MP_ACCESS_TOKEN?: string; MP_API_BASE?: string; PUBLIC_SITE_URL?: string }): MercadoPagoConfig | null {
  const token = env.MP_ACCESS_TOKEN?.trim();
  if (!token) return null;
  const api = env.MP_API_BASE && LOCAL_API.test(env.MP_API_BASE) ? env.MP_API_BASE : DEFAULT_API;
  const site = env.PUBLIC_SITE_URL?.trim().replace(/\/+$/, '') ?? '';
  return { token, api, siteUrl: SITE_URL.test(site) ? site : null };
}

// Fecha de la base (UTC, "AAAA-MM-DD HH:MM:SS") en el formato de Mercado Pago, en hora de Argentina
export function mercadoPagoDate(value: string) {
  const time = Date.parse(`${value.replace(' ', 'T')}Z`) - 3 * 60 * 60 * 1000;
  return `${new Date(time).toISOString().slice(0, 23)}-03:00`;
}

export async function createPreference(config: MercadoPagoConfig, order: CheckoutOrder) {
  const body = {
    items: order.items.map((item) => ({
      id: item.product_id,
      title: item.product_name,
      quantity: 1,
      unit_price: item.unit_price_cents / 100,
      currency_id: order.currency,
    })),
    payer: { email: order.buyer_email },
    external_reference: order.id,
    statement_descriptor: 'JFITNESS',
    binary_mode: false,
    expires: true,
    expiration_date_to: mercadoPagoDate(order.checkout_expires_at),
    ...(config.siteUrl ? {
      back_urls: { success: `${config.siteUrl}/compra/exito`, pending: `${config.siteUrl}/compra/pendiente`, failure: `${config.siteUrl}/compra/error` },
      auto_return: 'approved',
    } : {}),
  };
  let response: Response;
  try {
    response = await fetch(`${config.api}/checkout/preferences`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new MercadoPagoError(`sin respuesta (${error instanceof Error ? error.name : 'error'})`);
  }
  if (!response.ok) throw new MercadoPagoError(`respondió ${response.status}`);
  const data: any = await response.json().catch(() => null);
  if (typeof data?.id !== 'string' || !data.id) throw new MercadoPagoError('respuesta sin preferencia');
  if (typeof data.init_point !== 'string' || !CHECKOUT_URL.test(data.init_point)) throw new MercadoPagoError('respuesta sin dirección de pago de Mercado Pago');
  return { id: data.id as string, url: data.init_point as string };
}
