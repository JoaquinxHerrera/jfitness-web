import type { Product, SiteData } from './db';

// Portadas subidas desde el panel: un identificador aleatorio y la extensión del tipo detectado. La
// tienda no importa código del panel, así que repite la forma que genera
const COVER_PATH = '/media/covers/';
const COVER_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;
const COVER_TYPES: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

// Tipo de una portada a partir de su nombre; null si el nombre no tiene la forma del panel
export const coverType = (name: string) => (COVER_NAME.test(name) ? COVER_TYPES[name.slice(name.lastIndexOf('.') + 1)] : null);
const isPanelCover = (image: string | null) => Boolean(image?.startsWith(COVER_PATH) && coverType(image.slice(COVER_PATH.length)));

// Un producto solo se muestra si está publicado y tiene los datos para venderse, con una portada
// subida desde el panel: una imagen anterior de /img/ no cuenta
// Un combo además necesita que existan (sin archivar) todos los productos que incluye: sus PDFs son
// lo que se entrega
const isSellable = (product: Product, site: SiteData) =>
  product.status === 'published' && Boolean(product.name && product.description) && isPanelCover(product.image) && product.price !== null
  && product.includes.every((id) => site.products.some((included) => included.id === id && !included.includes.length));

export const publishedProducts = (site: SiteData) => site.products.filter((product) => isSellable(product, site));
// Nombres de los productos que incluye un combo, en su orden, sin el subtítulo ("Recetas Proteicas | …")
export const includedNames = (site: SiteData, product: Product) =>
  product.includes.map((id) => site.products.find((included) => included.id === id)?.name.split(' | ')[0].trim()).filter((name): name is string => Boolean(name));
export const featuredProducts = (site: SiteData) => publishedProducts(site).filter((product) => product.featured);
export const hasCatalog = (site: SiteData) => publishedProducts(site).length > 0;
export const publishedBySlug = (site: SiteData, slug: string | undefined) => publishedProducts(site).find((product) => product.slug === slug);
// Solo se sirve la portada de un producto que la tienda muestra
export const isPublishedCover = (site: SiteData, name: string) => publishedProducts(site).some((product) => product.image === `${COVER_PATH}${name}`);

// Categorías con al menos un producto a la venta, en el orden de la base
export const catalogCategories = (products: Product[]) =>
  [...new Map(products.map((product) => [product.categorySlug, product.categoryName])).entries()].map(([slug, name]) => ({ slug, name }));

export const formatPrice = (price: number, currency: string) =>
  new Intl.NumberFormat('es-AR', { style: 'currency', currency }).format(price);
