import { activePromo, discountedCents, promoNow } from './promo.ts';

export interface Product {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  // Lo que se cobra hoy, en ARS: con la promo aplicada si hay una vigente (src/lib/promo.ts)
  price: number | null;
  currency: string;
  // Precio fijo en USD para pagar con PayPal (desde el exterior), con la promo aplicada si hay una
  // vigente. Sin él, el producto no se paga con PayPal
  priceUsd: number | null;
  // Precio tachado a mostrar: el de referencia fijo del combo, siempre que tenga uno (también durante una
  // promo); si no, el normal durante una promo, o null
  comparePrice: number | null;
  // Texto de la promo vigente (null fuera de la promo)
  promoLabel: string | null;
  // Combo: productos que incluye, en orden (sus PDFs se entregan con el combo). Vacío si es suelto
  includes: string[];
  image: string | null;
  featured: boolean;
  status: 'draft' | 'published' | 'unpublished';
  categoryName: string;
  categorySlug: string;
}

export interface SiteData {
  home: any;
  coaching: any;
  settings: any;
  products: Product[];
}

// Un archivado nunca llega a la tienda, aunque su estado figure como publicado
const PRODUCTS_QUERY = `
  SELECT p.id, p.slug, p.name, p.description, p.price_cents, p.currency, p.price_usd_cents, p.compare_at_cents, p.image, p.featured, p.status,
         c.name AS category_name, c.slug AS category_slug
  FROM products p
  JOIN categories c ON c.id = p.category_id
  WHERE p.archived_at IS NULL
  ORDER BY c.position, p.created_at`;

const BUNDLES_QUERY = 'SELECT bundle_id, product_id FROM bundle_items ORDER BY bundle_id, position, product_id';

const money = (cents: number | null | undefined) => (cents === null || cents === undefined ? null : cents / 100);

// Datos que necesita cualquier página: contenido editable y catálogo, con los precios de hoy
export async function loadSiteData(db: D1Database, now: Date = promoNow()): Promise<SiteData> {
  const [content, products, bundles] = await db.batch<any>([
    db.prepare('SELECT key, value FROM content'),
    db.prepare(PRODUCTS_QUERY),
    db.prepare(BUNDLES_QUERY),
  ]);
  const documents = Object.fromEntries(content.results.map((row) => [row.key, JSON.parse(row.value)]));
  const includes = new Map<string, string[]>();
  for (const row of bundles.results) includes.set(row.bundle_id, [...(includes.get(row.bundle_id) ?? []), row.product_id]);
  const promo = activePromo(now);
  return {
    home: documents.home,
    coaching: documents.coaching,
    settings: documents.settings,
    products: products.results.map((row) => {
      const onPromo = Boolean(promo && row.price_cents);
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        description: row.description,
        price: onPromo ? money(discountedCents(row.price_cents, promo!)) : money(row.price_cents),
        currency: row.currency,
        priceUsd: promo && row.price_usd_cents ? money(discountedCents(row.price_usd_cents, promo)) : money(row.price_usd_cents),
        comparePrice: money(row.compare_at_cents ?? (onPromo ? row.price_cents : null)),
        promoLabel: onPromo ? promo!.label : null,
        includes: includes.get(row.id) ?? [],
        image: row.image,
        featured: Boolean(row.featured),
        status: row.status,
        categoryName: row.category_name,
        categorySlug: row.category_slug,
      };
    }),
  };
}
