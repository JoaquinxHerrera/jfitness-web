// Códigos de descuento (migración 0013). El comprador lo ingresa en el carrito; queda en una cookie
// solo con el texto del código, y en cada visita y al pagar se vuelve a buscar en la base: el
// porcentaje sale siempre del servidor, nunca del navegador.
//
// El descuento se aplica sobre el precio que se cobra ese día (db.ts, con la promo si hay una), producto
// por producto, con el mismo redondeo que la promo. Los productos rebajados son los que van al pedido,
// así Mercado Pago, PayPal (USD), el pedido guardado y GA4 usan exactamente los mismos importes.
import type { AstroCookies } from 'astro';
import type { Product } from './db';

export interface Discount {
  code: string;
  percent: number;
}

const CODE = /^[A-Z0-9]{3,20}$/;
export const CODE_COOKIE = 'jf_codigo';
const MAX_AGE = 60 * 60 * 24 * 30;

// Mayúsculas y sin espacios; null si no tiene la forma de un código
export function normalizeCode(value: unknown) {
  const code = String(value ?? '').trim().toUpperCase();
  return CODE.test(code) ? code : null;
}

export async function findActiveCode(db: D1Database, value: unknown): Promise<Discount | null> {
  const code = normalizeCode(value);
  if (!code) return null;
  return (await db.prepare('SELECT code, percent FROM discount_codes WHERE code = ? AND active = 1').bind(code).first<Discount>()) ?? null;
}

export const discountCents = (cents: number, percent: number) => Math.round((cents * (100 - percent)) / 100);
const money = (value: number | null, percent: number) => (value === null ? null : discountCents(Math.round(value * 100), percent) / 100);

// Los mismos productos con el código aplicado a lo que se cobra (ARS y USD). Sin código, tal cual
export const withDiscount = (products: Product[], discount: Discount | null): Product[] =>
  discount ? products.map((product) => ({ ...product, price: money(product.price, discount.percent), priceUsd: money(product.priceUsd, discount.percent) })) : products;

export const readCode = (cookies: AstroCookies) => normalizeCode(cookies.get(CODE_COOKIE)?.value);
export const writeCode = (cookies: AstroCookies, code: string, secure: boolean) =>
  cookies.set(CODE_COOKIE, code, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: MAX_AGE });
export const clearCode = (cookies: AstroCookies) => cookies.delete(CODE_COOKIE, { path: '/' });
