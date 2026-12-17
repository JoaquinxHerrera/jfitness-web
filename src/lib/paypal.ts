// PayPal Checkout (Orders API v2), del lado del servidor: pago desde el exterior, en USD.
// Sin SDK: llamadas a la API con fetch. El client secret y el token de acceso solo viajan en el
// encabezado Authorization y nunca se registran ni se muestran. La confirmación está en paypal-payments.ts.
//
// Ambiente (PAYPAL_ENV): 'sandbox' o 'live'. Sin él, o con otro valor, PayPal no está disponible.
// Sandbox nunca funciona en el dominio de producción: así un pago de prueba no puede dar acceso a un
// PDF real, aunque quede mal configurado. Pasar a producción = credenciales de live + PAYPAL_ENV='live'.
import type { CheckoutOrder } from './orders';

const APIS = { sandbox: 'https://api-m.sandbox.paypal.com', live: 'https://api-m.paypal.com' } as const;
// El comprador solo se redirige a PayPal, del mismo ambiente
const CHECKOUT_URLS = { sandbox: /^https:\/\/www\.sandbox\.paypal\.com\//, live: /^https:\/\/www\.paypal\.com\// } as const;
// Solo las pruebas cambian la API, y solo hacia un servidor local: las credenciales nunca salen a otro sitio
const LOCAL_API = /^http:\/\/127\.0\.0\.1:\d{2,5}$/;
const PRODUCTION_HOSTS = new Set(['jotafitness.com.ar', 'www.jotafitness.com.ar']);
// Direcciones de retorno: https, o http solo en local
const SITE_URL = /^(https:\/\/[a-z0-9.-]+(:\d+)?|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)$/i;
const TIMEOUT_MS = 10_000;

// Órdenes y capturas de PayPal: letras mayúsculas y números. Solo con esa forma se arma una ruta de la API
export const PAYPAL_ID = /^[A-Z0-9]{10,40}$/;
const ORDER_REFERENCE = /^[0-9a-f]{32}$/;

export type PaypalEnvironment = keyof typeof APIS;

export interface PaypalConfig {
  environment: PaypalEnvironment;
  clientId: string;
  clientSecret: string;
  webhookId: string | null;
  // Cuenta de la tienda (opcional): si está, el pago tiene que ser a esa cuenta
  merchantId: string | null;
  api: string;
  siteUrl: string;
}

export class PaypalError extends Error {
  constructor(message: string, readonly status = 0, readonly issue: string | null = null) {
    super(message);
  }
}

export interface PaypalEnv {
  PAYPAL_ENV?: string;
  PAYPAL_CLIENT_ID?: string;
  PAYPAL_CLIENT_SECRET?: string;
  PAYPAL_WEBHOOK_ID?: string;
  PAYPAL_MERCHANT_ID?: string;
  PAYPAL_API_BASE?: string;
  PUBLIC_SITE_URL?: string;
}

export function paypalConfig(env: PaypalEnv): PaypalConfig | null {
  const environment = env.PAYPAL_ENV?.trim();
  if (environment !== 'sandbox' && environment !== 'live') return null;
  const clientId = env.PAYPAL_CLIENT_ID?.trim();
  const clientSecret = env.PAYPAL_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const siteUrl = env.PUBLIC_SITE_URL?.trim().replace(/\/+$/, '') ?? '';
  if (!SITE_URL.test(siteUrl)) return null;
  if (environment === 'sandbox' && PRODUCTION_HOSTS.has(new URL(siteUrl).hostname)) return null;
  const api = env.PAYPAL_API_BASE && LOCAL_API.test(env.PAYPAL_API_BASE) ? env.PAYPAL_API_BASE : APIS[environment];
  const merchantId = env.PAYPAL_MERCHANT_ID?.trim();
  return { environment, clientId, clientSecret, webhookId: env.PAYPAL_WEBHOOK_ID?.trim() || null, merchantId: merchantId || null, api, siteUrl };
}

// Token de acceso (client credentials), guardado en memoria del Worker hasta un minuto antes de vencer
const tokens = new Map<string, { value: string; expires: number }>();

async function send(url: string, init: RequestInit) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new PaypalError(`sin respuesta (${error instanceof Error ? error.name : 'error'})`);
  }
}

async function accessToken(config: PaypalConfig) {
  const key = `${config.api}|${config.clientId}`;
  const cached = tokens.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  const response = await send(`${config.api}/v1/oauth2/token`, {
    method: 'POST',
    headers: { authorization: `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (!response.ok) throw new PaypalError(`el token respondió ${response.status}`, response.status);
  const data: any = await response.json().catch(() => null);
  if (typeof data?.access_token !== 'string' || !data.access_token) throw new PaypalError('respuesta sin token');
  const seconds = typeof data.expires_in === 'number' ? data.expires_in : 300;
  tokens.set(key, { value: data.access_token, expires: Date.now() + Math.max(seconds - 60, 30) * 1000 });
  return data.access_token as string;
}

async function call(config: PaypalConfig, method: string, path: string, body?: string, requestId?: string) {
  const token = await accessToken(config);
  return send(`${config.api}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(requestId ? { 'paypal-request-id': requestId } : {}),
      prefer: 'return=representation',
    },
    body,
  });
}

// Primer motivo de error que informa PayPal (p. ej. ORDER_ALREADY_CAPTURED), sin otros datos
async function failure(response: Response, what: string) {
  const data: any = await response.json().catch(() => null);
  const issue = typeof data?.details?.[0]?.issue === 'string' ? data.details[0].issue : typeof data?.name === 'string' ? data.name : null;
  return new PaypalError(`${what} respondió ${response.status}${issue ? ` (${issue})` : ''}`, response.status, issue);
}

const money = (cents: number) => (cents / 100).toFixed(2);

export interface PaypalOrder {
  id: string;
  status: string;
  // Pedido de la tienda (custom_id)
  reference: string | null;
  approveUrl: string | null;
  captureIds: string[];
}

function readOrder(config: PaypalConfig, data: any): PaypalOrder {
  if (typeof data?.id !== 'string' || !PAYPAL_ID.test(data.id) || typeof data.status !== 'string') throw new PaypalError('respuesta de orden incompleta');
  const unit = Array.isArray(data.purchase_units) ? data.purchase_units[0] : null;
  const links: any[] = Array.isArray(data.links) ? data.links : [];
  const approve = links.find((link) => (link?.rel === 'payer-action' || link?.rel === 'approve') && typeof link.href === 'string');
  const captures: any[] = Array.isArray(unit?.payments?.captures) ? unit.payments.captures : [];
  return {
    id: data.id,
    status: data.status,
    reference: typeof unit?.custom_id === 'string' && ORDER_REFERENCE.test(unit.custom_id) ? unit.custom_id : null,
    approveUrl: approve && CHECKOUT_URLS[config.environment].test(approve.href) ? approve.href : null,
    captureIds: captures.map((capture) => capture?.id).filter((id): id is string => typeof id === 'string' && PAYPAL_ID.test(id)),
  };
}

// POST /v2/checkout/orders con lo registrado en el pedido. PayPal-Request-Id = pedido: reintentar no crea
// otra orden. invoice_id = pedido: PayPal no deja cobrar dos veces la misma factura
export async function createOrder(config: PaypalConfig, order: CheckoutOrder) {
  if (order.currency !== 'USD') throw new PaypalError('el pedido no es en USD');
  const body = {
    intent: 'CAPTURE',
    purchase_units: [{
      reference_id: order.id,
      custom_id: order.id,
      invoice_id: order.id,
      description: 'JFitness: productos digitales (PDF)',
      soft_descriptor: 'JFITNESS',
      amount: { currency_code: 'USD', value: money(order.total_cents), breakdown: { item_total: { currency_code: 'USD', value: money(order.total_cents) } } },
      items: order.items.map((item) => ({
        name: item.product_name.slice(0, 127),
        sku: item.product_id.slice(0, 127),
        quantity: '1',
        category: 'DIGITAL_GOODS',
        unit_amount: { currency_code: 'USD', value: money(item.unit_price_cents) },
      })),
    }],
    payment_source: {
      paypal: {
        experience_context: {
          brand_name: 'JFitness',
          shipping_preference: 'NO_SHIPPING',
          user_action: 'PAY_NOW',
          return_url: `${config.siteUrl}/compra/paypal`,
          cancel_url: `${config.siteUrl}/carrito`,
        },
      },
    },
  };
  const response = await call(config, 'POST', '/v2/checkout/orders', JSON.stringify(body), `jf-crear-${order.id}`);
  if (!response.ok) throw await failure(response, 'crear la orden');
  const created = readOrder(config, await response.json().catch(() => null));
  if (created.reference !== null && created.reference !== order.id) throw new PaypalError('la orden no es de este pedido');
  return created;
}

// GET /v2/checkout/orders/{id}. null si no existe (404)
export async function getOrder(config: PaypalConfig, id: string): Promise<PaypalOrder | null> {
  if (!PAYPAL_ID.test(id)) return null;
  const response = await call(config, 'GET', `/v2/checkout/orders/${id}`);
  if (response.status === 404) return null;
  if (!response.ok) throw await failure(response, 'consultar la orden');
  return readOrder(config, await response.json().catch(() => null));
}

// POST /v2/checkout/orders/{id}/capture. Idempotente para el mismo pedido (PayPal-Request-Id). Una orden
// ya capturada no es un error: se devuelve la orden actual
export async function captureOrder(config: PaypalConfig, id: string, orderId: string): Promise<PaypalOrder> {
  if (!PAYPAL_ID.test(id)) throw new PaypalError('orden con otra forma');
  const response = await call(config, 'POST', `/v2/checkout/orders/${id}/capture`, '{}', `jf-capturar-${orderId}`);
  if (response.ok) return readOrder(config, await response.json().catch(() => null));
  const error = await failure(response, 'capturar la orden');
  if (error.issue === 'ORDER_ALREADY_CAPTURED') {
    const current = await getOrder(config, id);
    if (current) return current;
  }
  throw error;
}

// Lo que la tienda usa de una captura. Nunca los datos del pagador
export interface PaypalCapture {
  id: string;
  status: string;
  statusReason: string | null;
  amountCents: number;
  currency: string;
  reference: string | null;
  payeeMerchantId: string | null;
  createdAt: string | null;
  updatedAt: string;
}

function utc(value: unknown) {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

// GET /v2/payments/captures/{id}, con las credenciales de la tienda: PayPal no devuelve capturas de
// otras cuentas. null si no existe (404); cualquier otra falla o una respuesta incompleta es un error
export async function getCapture(config: PaypalConfig, id: string): Promise<PaypalCapture | null> {
  if (!PAYPAL_ID.test(id)) return null;
  const response = await call(config, 'GET', `/v2/payments/captures/${id}`);
  if (response.status === 404) return null;
  if (!response.ok) throw await failure(response, 'consultar la captura');
  const data: any = await response.json().catch(() => null);
  const value = Number(data?.amount?.value);
  const updatedAt = utc(data?.update_time) ?? utc(data?.create_time);
  if (data?.id !== id || typeof data.status !== 'string' || !data.status || !Number.isFinite(value) || value < 0
    || typeof data.amount?.currency_code !== 'string' || !updatedAt) {
    throw new PaypalError('respuesta de captura incompleta');
  }
  return {
    id,
    status: data.status,
    statusReason: typeof data.status_details?.reason === 'string' ? data.status_details.reason : null,
    amountCents: Math.round(value * 100),
    currency: data.amount.currency_code,
    reference: typeof data.custom_id === 'string' && ORDER_REFERENCE.test(data.custom_id) ? data.custom_id : null,
    payeeMerchantId: typeof data.payee?.merchant_id === 'string' ? data.payee.merchant_id : null,
    createdAt: utc(data.create_time),
    updatedAt,
  };
}

// Firma del aviso: la verifica PayPal (POST /v1/notifications/verify-webhook-signature) con el
// webhook de la tienda. El evento va tal como llegó (texto original): volver a serializarlo puede
// cambiar el texto firmado. true solo con verification_status SUCCESS; un error de PayPal se lanza
export async function verifyWebhook(config: PaypalConfig, headers: Headers, rawEvent: string) {
  if (!config.webhookId) return false;
  const value = (name: string) => headers.get(name)?.trim() ?? '';
  const fields = {
    auth_algo: value('paypal-auth-algo'),
    cert_url: value('paypal-cert-url'),
    transmission_id: value('paypal-transmission-id'),
    transmission_sig: value('paypal-transmission-sig'),
    transmission_time: value('paypal-transmission-time'),
  };
  if (Object.values(fields).some((field) => !field || field.length > 2048)) return false;
  const body = `{${Object.entries({ ...fields, webhook_id: config.webhookId }).map(([key, field]) => `${JSON.stringify(key)}:${JSON.stringify(field)}`).join(',')},"webhook_event":${rawEvent}}`;
  const response = await call(config, 'POST', '/v1/notifications/verify-webhook-signature', body);
  if (!response.ok) throw await failure(response, 'verificar la firma');
  const data: any = await response.json().catch(() => null);
  return data?.verification_status === 'SUCCESS';
}
