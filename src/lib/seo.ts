// SEO de la tienda: dirección canónica, imagen para compartir, títulos de búsqueda, sitemap y datos
// estructurados (Schema.org). Todo sale del catálogo publicado y de los datos del titular: nada se
// inventa acá. Los nombres comerciales, precios y descripciones se editan en el panel, no en este archivo.
import type { Product, SiteData } from './db';
import { hasCatalog, publishedProducts } from './catalog';
import { SELLER, SOCIAL } from './seller';

// Dominio de la tienda. La dirección canónica siempre es la de producción, también en local
export const SITE_ORIGIN = `https://${SELLER.site}`;
export const absoluteUrl = (path: string) => `${SITE_ORIGIN}/${path.replace(/^\/+/, '')}`;

// Ruta canónica: sin barra final (salvo el inicio) y sin parámetros
export const canonicalPath = (pathname: string) => '/' + pathname.replace(/^\/+|\/+$/g, '');

// Imagen para compartir de las páginas sin imagen propia (la portada del inicio, horizontal)
export const DEFAULT_SHARE_IMAGE = {
  path: '/img/jf-portada-escritorio.jpg',
  width: 1560,
  height: 878,
  alt: 'Jota, coach de JFitness, en el gimnasio',
};

// Título de búsqueda de cada producto, sin cambiar su nombre comercial. Un producto sin entrada usa
// su nombre. Las frases salen del contenido de cada producto
const PRODUCT_SEARCH_TITLES: Record<string, string> = {
  'recetas-proteicas': 'Recetas Proteicas: 30 recetas altas en proteína',
  'guia-de-definicion': 'Guía de Definición: perder grasa sin perder músculo',
};
export const productTitle = (product: Product) => `${PRODUCT_SEARCH_TITLES[product.slug] ?? product.name} | JFitness`;
export const coverAlt = (product: Product) => `Portada de ${product.name}`;

// Páginas indexables: las comerciales y las fichas publicadas. Lo legal, el carrito, la compra, las
// descargas y Mis compras quedan fuera (llevan noindex)
export function sitemapPaths(site: SiteData) {
  const paths = ['/', '/asesorias'];
  if (hasCatalog(site)) paths.push('/productos');
  for (const product of publishedProducts(site)) paths.push(`/productos/${encodeURIComponent(product.slug)}`);
  return paths;
}

// JSON dentro de <script>: sin "<" literal, para que el texto no pueda cerrar la etiqueta
export const jsonLd = (data: unknown) => JSON.stringify(data).replace(/</g, '\\u003c');

const ORGANIZATION_ID = `${SITE_ORIGIN}/#organizacion`;

export const organizationJsonLd = () => ({
  '@context': 'https://schema.org',
  '@type': 'Organization',
  '@id': ORGANIZATION_ID,
  name: SELLER.brand,
  alternateName: ['Jota Fitness', 'JotaFitness', 'JFitness'],
  url: `${SITE_ORIGIN}/`,
  logo: absoluteUrl('/img/logos/jf-logo-horizontal-fondo-negro.svg'),
  email: SELLER.email,
  telephone: SELLER.whatsappUrl.replace('https://wa.me/', '+'),
  sameAs: SOCIAL.map((profile) => profile.url),
});

// Inicio: el coach. Solo nombre de pila y apodo, como en la página
export const personJsonLd = () => ({
  '@context': 'https://schema.org',
  '@type': 'Person',
  '@id': `${SITE_ORIGIN}/#jota`,
  name: 'Joaquín',
  alternateName: 'Jota',
  jobTitle: 'Coach de entrenamiento y nutrición online',
  url: `${SITE_ORIGIN}/`,
  sameAs: SOCIAL.map((profile) => profile.url),
  worksFor: { '@id': ORGANIZATION_ID },
});

// Inicio: preguntas frecuentes, con las mismas preguntas y respuestas que muestra la sección
export const faqPageJsonLd = (items: { question: string; answer: string }[]) => ({
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: items.map((item) => ({
    '@type': 'Question',
    name: item.question,
    acceptedAnswer: { '@type': 'Answer', text: item.answer },
  })),
});

// Inicio: la asesoría online con el precio mensual y trimestral de cada plan (salen de la base, igual
// que las tarjetas de planes)
export const coachingServiceJsonLd = (coaching: any) => {
  const offer = (name: string, price: number, months: number) => ({
    '@type': 'Offer',
    name,
    price: price.toFixed(2),
    priceCurrency: coaching.currency,
    url: absoluteUrl('/asesorias'),
    priceSpecification: {
      '@type': 'UnitPriceSpecification',
      price: price.toFixed(2),
      priceCurrency: coaching.currency,
      billingDuration: `P${months}M`,
    },
  });
  return {
    '@context': 'https://schema.org',
    '@type': 'Service',
    '@id': `${SITE_ORIGIN}/#asesoria-online`,
    name: 'Asesoría online',
    serviceType: 'Asesoría online de entrenamiento y alimentación',
    provider: { '@id': ORGANIZATION_ID },
    areaServed: { '@type': 'Country', name: 'Argentina' },
    url: absoluteUrl('/asesorias'),
    offers: coaching.plans.flatMap((plan: any) => [
      offer(`${plan.name} (1 mes)`, plan.monthlyPrice, 1),
      offer(`${plan.name} (3 meses)`, plan.quarterlyPrice, 3),
    ]),
  };
};

export const websiteJsonLd = () => ({
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  '@id': `${SITE_ORIGIN}/#sitio`,
  name: SELLER.brand,
  url: `${SITE_ORIGIN}/`,
  inLanguage: 'es-AR',
  publisher: { '@id': ORGANIZATION_ID },
});

// Solo para un producto a la venta (publicado, con precio, descripción y portada): por eso InStock
export const productJsonLd = (product: Product) => {
  const url = absoluteUrl(`/productos/${encodeURIComponent(product.slug)}`);
  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    description: product.description?.trim(),
    image: [absoluteUrl(product.image!)],
    url,
    category: product.categoryName,
    brand: { '@type': 'Brand', name: SELLER.brand },
    offers: {
      '@type': 'Offer',
      url,
      price: product.price!.toFixed(2),
      priceCurrency: product.currency,
      availability: 'https://schema.org/InStock',
      seller: { '@type': 'Organization', '@id': ORGANIZATION_ID, name: SELLER.brand },
    },
  };
};
