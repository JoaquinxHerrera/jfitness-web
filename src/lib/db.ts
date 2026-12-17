export interface Product {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  price: number | null;
  currency: string;
  // Precio fijo en USD para pagar con PayPal (desde el exterior). Sin él, el producto no se paga con PayPal
  priceUsd: number | null;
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
  SELECT p.id, p.slug, p.name, p.description, p.price_cents, p.currency, p.price_usd_cents, p.image, p.featured, p.status,
         c.name AS category_name, c.slug AS category_slug
  FROM products p
  JOIN categories c ON c.id = p.category_id
  WHERE p.archived_at IS NULL
  ORDER BY c.position, p.created_at`;

// Datos que necesita cualquier página: contenido editable y catálogo.
export async function loadSiteData(db: D1Database): Promise<SiteData> {
  const [content, products] = await db.batch<any>([
    db.prepare('SELECT key, value FROM content'),
    db.prepare(PRODUCTS_QUERY),
  ]);
  const documents = Object.fromEntries(content.results.map((row) => [row.key, JSON.parse(row.value)]));
  return {
    home: documents.home,
    coaching: documents.coaching,
    settings: documents.settings,
    products: products.results.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      price: row.price_cents === null ? null : row.price_cents / 100,
      currency: row.currency,
      priceUsd: row.price_usd_cents === null || row.price_usd_cents === undefined ? null : row.price_usd_cents / 100,
      image: row.image,
      featured: Boolean(row.featured),
      status: row.status,
      categoryName: row.category_name,
      categorySlug: row.category_slug,
    })),
  };
}
