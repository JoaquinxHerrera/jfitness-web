import products from '../data/products.json';

export type Product = (typeof products)[number];

// Un producto solo se muestra si está publicado y tiene los datos para venderse.
const isSellable = (product: Product) =>
  product.status === 'published' && Boolean(product.name && product.description && product.image) && product.price !== null;

export const publishedProducts = products.filter(isSellable);
export const featuredProducts = publishedProducts.filter((product) => product.featured);
export const hasCatalog = publishedProducts.length > 0;

export const formatPrice = (price: number, currency: string) =>
  new Intl.NumberFormat('es-AR', { style: 'currency', currency }).format(price);
