import type { Product, SiteData } from './db';

// Un producto solo se muestra si está publicado y tiene los datos para venderse.
const isSellable = (product: Product) =>
  product.status === 'published' && Boolean(product.name && product.description && product.image) && product.price !== null;

export const publishedProducts = (site: SiteData) => site.products.filter(isSellable);
export const featuredProducts = (site: SiteData) => publishedProducts(site).filter((product) => product.featured);
export const hasCatalog = (site: SiteData) => publishedProducts(site).length > 0;

export const formatPrice = (price: number, currency: string) =>
  new Intl.NumberFormat('es-AR', { style: 'currency', currency }).format(price);
