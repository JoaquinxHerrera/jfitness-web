import { productListPage, STATE_LABELS } from './product-views.ts';
import type { Env, Route } from './types.ts';

export type ProductState = 'draft' | 'published' | 'unpublished' | 'archived';

export interface ProductRow {
  id: string;
  name: string;
  price_cents: number | null;
  currency: string;
  image: string | null;
  state: ProductState;
  category_name: string;
}

const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

// Archivado no es un valor de status: se guarda en archived_at, y status queda sin publicar
const PRODUCT_LIST = `
  SELECT p.id, p.name, p.price_cents, p.currency, p.image, c.name AS category_name,
         CASE WHEN p.archived_at IS NOT NULL THEN 'archived' ELSE p.status END AS state
  FROM products p
  JOIN categories c ON c.id = p.category_id
  ORDER BY c.position, p.created_at`;

export async function listProducts(env: Env) {
  const { results } = await env.DB.prepare(PRODUCT_LIST).all<ProductRow>();
  return results;
}

export const countActiveProducts = async (env: Env) =>
  (await env.DB.prepare('SELECT COUNT(*) AS total FROM products WHERE archived_at IS NULL').first<{ total: number }>())?.total ?? 0;

export const productRoutes: Route[] = [
  {
    method: 'GET',
    path: '/products',
    handler: async ({ env, url, session, nonce }) => {
      const requested = url.searchParams.get('estado') ?? '';
      const filter = requested in STATE_LABELS ? requested : '';
      const products = await listProducts(env);
      const visible = products.filter((item) => (filter ? item.state === filter : item.state !== 'archived'));
      return html(productListPage(nonce, session.csrfToken, visible, filter));
    },
  },
];
