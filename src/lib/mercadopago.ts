// Mercado Pago Checkout Pro: crea la preferencia de pago de un pedido ya registrado y consulta pagos.
// Sin SDK: llamadas a la API con fetch. El access token solo viaja en el encabezado Authorization y
// nunca se registra ni se muestra. La confirmación de pagos está en payments.ts.
import type { CheckoutOrder } from './orders';

const DEFAULT_API = 'https://api.mercadopago.com';
// Solo las pruebas cambian la API, y solo hacia un servidor local: el token nunca sale a otro sitio
const LOCAL_API = /^http:\/\/127\.0\.0\.1:\d{2,5}$/;
// Mercado Pago descarta las direcciones de retorno que no son https
const SITE_URL = /^https:\/\/[a-z0-9.-]+(:\d+)?$/i;
// El comprador solo se redirige a Mercado Pago
const CHECKOUT_URL = /^https:\/\/([a-z0-9-]+\.)*mercadopago\.com(\.[a-z]{2})?\//i;
const TIMEOUT_MS = 10_000;
// La cuenta de la tienda (collector_id de sus pagos) se configura en MP_COLLECTOR_ID: no se deduce
// del formato del token, que Mercado Pago no documenta. Sin ella la tienda no inicia pagos ni los
// confirma. Que corresponda al token se comprueba con scripts/verify-mp-account.mjs
// Números de pago y de cuenta: solo dígitos, así nunca se arma otra ruta de la API
export const PAYMENT_ID = /^\d{1,20}$/;
const ACCOUNT_ID = PAYMENT_ID;
// Efectivo: queda pendiente días y no sirve para la descarga inmediata (MVP, sección 3)
const EXCLUDED_PAYMENT_TYPES = ['ticket', 'atm'];

export interface MercadoPagoConfig {
  token: string;
  api: string;
  siteUrl: string | null;
  collectorId: string;
  // Solo el Cron (etapa B): un fetch que cuenta cada llamada contra el presupuesto de la corrida
  fetch?: typeof fetch;
}

// Pedidos: 32 caracteres hexadecimales (orders.ts). Solo con esa forma se arma una búsqueda
const ORDER_REFERENCE = /^[0-9a-f]{32}$/;
// Preferencias: letras, números y guiones ("<cuenta>-<uuid>")
const PREFERENCE_ID = /^[A-Za-z0-9-]{1,100}$/;
// Máximo de resultados por página de la búsqueda de pagos: observado en el sandbox el 18/11/2026
// (1000 responde; 1001 da error 500). No figura en la documentación
export const SEARCH_LIMIT = 1000;

export class MercadoPagoError extends Error {}

export function mercadoPagoConfig(env: { MP_ACCESS_TOKEN?: string; MP_COLLECTOR_ID?: string; MP_API_BASE?: string; PUBLIC_SITE_URL?: string }): MercadoPagoConfig | null {
  const token = env.MP_ACCESS_TOKEN?.trim();
  const collectorId = env.MP_COLLECTOR_ID?.trim() ?? '';
  if (!token || !ACCOUNT_ID.test(collectorId)) return null;
  const api = env.MP_API_BASE && LOCAL_API.test(env.MP_API_BASE) ? env.MP_API_BASE : DEFAULT_API;
  const site = env.PUBLIC_SITE_URL?.trim().replace(/\/+$/, '') ?? '';
  return { token, api, siteUrl: SITE_URL.test(site) ? site : null, collectorId };
}

// GET /users/me: el número de la cuenta del token. Solo lo usa la verificación de MP_COLLECTOR_ID
// (scripts/verify-mp-account.mjs), nunca la confirmación de pagos. No figura en la referencia
// oficial de Mercado Pago; lo usa su SDK de Python y respondió en el sandbox el 15/11/2026
export async function getAccountId(config: Pick<MercadoPagoConfig, 'token' | 'api'>) {
  const response = await call(config, 'GET', '/users/me');
  if (!response.ok) throw new MercadoPagoError(`respondió ${response.status}`);
  const data: any = await response.json().catch(() => null);
  const id = data?.id === undefined || data?.id === null ? '' : String(data.id);
  if (!ACCOUNT_ID.test(id)) throw new MercadoPagoError('respuesta sin número de cuenta');
  return id;
}

// Fecha de la base (UTC, "AAAA-MM-DD HH:MM:SS") en el formato de Mercado Pago, en hora de Argentina
export function mercadoPagoDate(value: string) {
  const time = Date.parse(`${value.replace(' ', 'T')}Z`) - 3 * 60 * 60 * 1000;
  return `${new Date(time).toISOString().slice(0, 23)}-03:00`;
}

// Fecha de Mercado Pago (con zona horaria) en ISO UTC, comparable como texto; null si no es una fecha
function utc(value: unknown) {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

async function call(config: Pick<MercadoPagoConfig, 'token' | 'api' | 'fetch'>, method: string, path: string, body?: unknown) {
  try {
    return await (config.fetch ?? fetch)(`${config.api}${path}`, {
      method,
      headers: { authorization: `Bearer ${config.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new MercadoPagoError(`sin respuesta (${error instanceof Error ? error.name : 'error'})`);
  }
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
    payment_methods: { excluded_payment_types: EXCLUDED_PAYMENT_TYPES.map((id) => ({ id })) },
    ...(config.siteUrl ? {
      back_urls: { success: `${config.siteUrl}/compra/exito`, pending: `${config.siteUrl}/compra/pendiente`, failure: `${config.siteUrl}/compra/error` },
      auto_return: 'approved',
      // Mercado Pago avisa solo de los pagos de esta preferencia. La ruta del aviso llega en la etapa B
      notification_url: `${config.siteUrl}/api/mp/aviso`,
    } : {}),
  };
  const response = await call(config, 'POST', '/checkout/preferences', body);
  if (!response.ok) throw new MercadoPagoError(`respondió ${response.status}`);
  const data: any = await response.json().catch(() => null);
  if (typeof data?.id !== 'string' || !data.id) throw new MercadoPagoError('respuesta sin preferencia');
  if (typeof data.init_point !== 'string' || !CHECKOUT_URL.test(data.init_point)) throw new MercadoPagoError('respuesta sin dirección de pago de Mercado Pago');
  return { id: data.id as string, url: data.init_point as string };
}

// Lo que la tienda usa de un pago. Nunca los datos del pagador
export interface MercadoPagoPayment {
  id: string;
  status: string;
  statusDetail: string | null;
  amountCents: number;
  refundedCents: number;
  currency: string;
  collectorId: string | null;
  externalReference: string | null;
  dateCreated: string | null;
  dateApproved: string | null;
  updatedAt: string;
}

// GET /v1/payments/{id}. null si Mercado Pago dice que el pago no existe (404); cualquier otra falla
// o una respuesta incompleta es un error, que quien llama reintenta
export async function getPayment(config: MercadoPagoConfig, id: string): Promise<MercadoPagoPayment | null> {
  if (!PAYMENT_ID.test(id)) return null;
  const response = await call(config, 'GET', `/v1/payments/${id}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new MercadoPagoError(`respondió ${response.status}`);
  const data: any = await response.json().catch(() => null);
  const updatedAt = utc(data?.date_last_updated);
  if (String(data?.id) !== id || typeof data.status !== 'string' || !data.status || typeof data.transaction_amount !== 'number'
    || typeof data.currency_id !== 'string' || !updatedAt) {
    throw new MercadoPagoError('respuesta de pago incompleta');
  }
  const refunded = typeof data.transaction_amount_refunded === 'number' ? data.transaction_amount_refunded : 0;
  return {
    id,
    status: data.status,
    statusDetail: typeof data.status_detail === 'string' ? data.status_detail : null,
    amountCents: Math.round(data.transaction_amount * 100),
    refundedCents: Math.round(refunded * 100),
    currency: data.currency_id,
    collectorId: data.collector_id === undefined || data.collector_id === null ? null : String(data.collector_id),
    externalReference: typeof data.external_reference === 'string' && data.external_reference ? data.external_reference : null,
    dateCreated: utc(data.date_created),
    dateApproved: utc(data.date_approved),
    updatedAt,
  };
}

// GET /v1/payments/search por external_reference, de la más vieja a la más nueva: un pago nuevo queda
// al final y no desplaza las páginas ya leídas. Devuelve solo los números de pago de ese pedido
export async function searchPayments(config: MercadoPagoConfig, orderId: string, offset: number, limit = SEARCH_LIMIT) {
  if (!ORDER_REFERENCE.test(orderId) || !Number.isInteger(offset) || offset < 0) throw new MercadoPagoError('búsqueda inválida');
  const response = await call(config, 'GET', `/v1/payments/search?external_reference=${orderId}&sort=date_created&criteria=asc&limit=${limit}&offset=${offset}`);
  if (!response.ok) throw new MercadoPagoError(`respondió ${response.status}`);
  const data: any = await response.json().catch(() => null);
  if (!Array.isArray(data?.results) || typeof data?.paging?.total !== 'number') throw new MercadoPagoError('respuesta de búsqueda incompleta');
  const ids = data.results
    .filter((payment: any) => payment?.external_reference === orderId && PAYMENT_ID.test(String(payment?.id)))
    .map((payment: any) => String(payment.id));
  return { ids, read: data.results.length as number, total: data.paging.total as number };
}

export interface MercadoPagoPreference {
  id: string;
  expires: boolean;
  expirationDateTo: string | null;
}

const preferenceFrom = (data: any): MercadoPagoPreference | null =>
  typeof data?.id === 'string' && PREFERENCE_ID.test(data.id)
    ? { id: data.id, expires: data.expires === true, expirationDateTo: utc(data.expiration_date_to) }
    : null;

// GET /checkout/preferences/{id}: para verificar que la preferencia ya no acepta pagos
export async function getPreference(config: MercadoPagoConfig, id: string) {
  if (!PREFERENCE_ID.test(id)) throw new MercadoPagoError('preferencia inválida');
  const response = await call(config, 'GET', `/checkout/preferences/${id}`);
  if (!response.ok) throw new MercadoPagoError(`respondió ${response.status}`);
  const preference = preferenceFrom(await response.json().catch(() => null));
  if (!preference || preference.id !== id) throw new MercadoPagoError('respuesta de preferencia incompleta');
  return preference;
}

// GET /checkout/preferences/search por external_reference: para un pedido sin preferencia guardada
// (la creación falló o no respondió, pero Mercado Pago pudo haberla creado). Verificado en el sandbox
// el 18/11/2026. Nunca se usa para guardar la preferencia en el pedido: el checkout no cambia
export async function searchPreferences(config: MercadoPagoConfig, orderId: string) {
  if (!ORDER_REFERENCE.test(orderId)) throw new MercadoPagoError('búsqueda inválida');
  const response = await call(config, 'GET', `/checkout/preferences/search?external_reference=${orderId}`);
  if (!response.ok) throw new MercadoPagoError(`respondió ${response.status}`);
  const data: any = await response.json().catch(() => null);
  if (!Array.isArray(data?.elements)) throw new MercadoPagoError('respuesta de búsqueda incompleta');
  return data.elements.filter((element: any) => element?.external_reference === orderId).map(preferenceFrom).filter(Boolean) as MercadoPagoPreference[];
}
