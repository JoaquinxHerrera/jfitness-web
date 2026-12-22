// Carrito: una cookie con los identificadores de los productos, sin precios ni cantidades (cada producto
// digital va una sola vez). Lo que dice la cookie no se cree: en cada pedido se cruza con la base y
// solo quedan los productos a la venta, con el nombre y el precio que tienen ahí.
import type { AstroCookies } from 'astro';
import type { Product, SiteData } from './db';
import { publishedProducts } from './catalog';

export const CART_COOKIE = 'jf_cart';
export const MAX_CART_ITEMS = 20;
const PRODUCT_ID = /^[a-z0-9-]{1,64}$/;
const THIRTY_DAYS = 60 * 60 * 24 * 30;

// Identificadores de la cookie, sin repetidos ni valores con otra forma
export function readCartIds(cookies: AstroCookies) {
  const raw = cookies.get(CART_COOKIE)?.value ?? '';
  return [...new Set(raw.split('.').filter((id) => PRODUCT_ID.test(id)))].slice(0, MAX_CART_ITEMS);
}

export function writeCartIds(cookies: AstroCookies, ids: string[], secure: boolean) {
  if (!ids.length) {
    cookies.delete(CART_COOKIE, { path: '/' });
    return;
  }
  cookies.set(CART_COOKIE, ids.join('.'), { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: THIRTY_DAYS });
}

// Productos del carrito que siguen a la venta, en el orden en que se agregaron
export function cartProducts(site: SiteData, ids: string[]) {
  const sellable = new Map(publishedProducts(site).filter((product) => product.price !== null && product.price > 0).map((product) => [product.id, product]));
  return ids.map((id) => sellable.get(id)).filter((product): product is Product => Boolean(product));
}

// Lo que ya viene dentro de un combo del carrito no se cobra dos veces: se saca (un producto suelto
// incluido en el combo, o un combo más chico contenido en otro). Devuelve lo que queda y lo que salió,
// con el combo que lo incluye, para avisarle al comprador
export function withoutIncluded(products: Product[]) {
  const contents = (product: Product) => (product.includes.length ? product.includes : [product.id]);
  // Se busca primero en el combo más grande, así el aviso nombra al que queda en el carrito
  const bundles = products.map((bundle, other) => ({ bundle, other })).filter(({ bundle }) => bundle.includes.length)
    .sort((a, b) => b.bundle.includes.length - a.bundle.includes.length || a.other - b.other);
  const coveredBy = (product: Product, index: number) => bundles.find(({ bundle, other }) => {
    if (bundle === product) return false;
    const own = contents(product);
    if (!own.every((id) => bundle.includes.includes(id))) return false;
    // Dos combos con el mismo contenido: queda el primero que se agregó
    return own.length < bundle.includes.length || other < index;
  })?.bundle;
  const kept: Product[] = [];
  const removed: { product: Product; bundle: Product }[] = [];
  products.forEach((product, index) => {
    const bundle = coveredBy(product, index);
    if (bundle) removed.push({ product, bundle });
    else kept.push(product);
  });
  return { kept, removed };
}

// Importes en centavos, como en la base, para no sumar con decimales
export const priceCents = (product: Product) => Math.round(product.price! * 100);
export const totalCents = (products: Product[]) => products.reduce((sum, product) => sum + priceCents(product), 0);
