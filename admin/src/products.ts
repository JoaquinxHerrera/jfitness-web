import { audit } from './auth.ts';
import { productFormPage, productListPage, STATE_LABELS } from './product-views.ts';
import type { Env, RequestContext, Route } from './types.ts';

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

export interface Category {
  id: string;
  name: string;
}

interface StoredProduct {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  price_cents: number | null;
  category_id: string;
  featured: number;
  status: 'draft' | 'published' | 'unpublished';
}

// Los datos tal como se escribieron en el formulario
export interface ProductValues {
  name: string;
  slug: string;
  description: string;
  price: string;
  category_id: string;
  featured: boolean;
}

const MAX_NAME = 120;
const MAX_SLUG = 80;
const MAX_DESCRIPTION = 5000;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Se aceptan 12500, 12500,50 y 12.500,50. Un punto sin tres cifras detrás es ambiguo: 12.50 se rechaza
const PRICE = /^(?:\d{1,9}|\d{1,3}(?:\.\d{3}){1,2})(?:,\d{1,2})?$/;

const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
const notFound = () => Response.json({ error: 'No encontrado' }, { status: 404 });
const redirect = (location: string) => new Response(null, { status: 303, headers: { location } });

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

// Devuelve centavos, null si quedó vacío y undefined si no es un precio válido
export function parsePrice(text: string) {
  if (!text) return null;
  if (!PRICE.test(text)) return undefined;
  const [whole, decimals = ''] = text.replaceAll('.', '').split(',');
  const cents = Number(whole) * 100 + Number(decimals.padEnd(2, '0'));
  return cents > 0 ? cents : undefined;
}

const priceText = (cents: number | null) => {
  if (cents === null) return '';
  const decimals = cents % 100;
  return `${Math.floor(cents / 100)}${decimals ? `,${String(decimals).padStart(2, '0')}` : ''}`;
};

export const slugify = (name: string) =>
  name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, MAX_SLUG).replace(/^-+|-+$/g, '');

const listCategories = async (env: Env) =>
  (await env.DB.prepare('SELECT id, name FROM categories ORDER BY position').all<Category>()).results;

const findProduct = (env: Env, id: string) =>
  env.DB.prepare('SELECT id, slug, name, description, price_cents, category_id, featured, status FROM products WHERE id = ?').bind(id).first<StoredProduct>();

const storedValues = (product: StoredProduct): ProductValues => ({
  name: product.name,
  slug: product.slug,
  description: product.description ?? '',
  price: priceText(product.price_cents),
  category_id: product.category_id,
  featured: Boolean(product.featured),
});

function readValues(form: FormData | null): ProductValues {
  // Un archivo enviado en lugar de texto cuenta como campo vacío
  const field = (name: string) => {
    const value = form?.get(name);
    return typeof value === 'string' ? value.trim() : '';
  };
  return {
    name: field('name'),
    slug: field('slug'),
    description: field('description'),
    price: field('price'),
    category_id: field('category_id'),
    featured: form?.get('featured') === 'on',
  };
}

async function validate(env: Env, values: ProductValues, categories: Category[], id: string | null) {
  const errors: string[] = [];
  if (!values.name) errors.push('Escribí un nombre.');
  if (values.name.length > MAX_NAME) errors.push(`El nombre admite hasta ${MAX_NAME} caracteres.`);
  if (values.description.length > MAX_DESCRIPTION) errors.push(`La descripción admite hasta ${MAX_DESCRIPTION} caracteres.`);
  if (!categories.some((category) => category.id === values.category_id)) errors.push('Elegí una categoría.');
  const price_cents = parsePrice(values.price);
  if (price_cents === undefined) errors.push('El precio debe ser mayor a cero y escribirse como 12500 o 12.500,50. También puede quedar vacío.');

  if (values.slug.length > MAX_SLUG || !SLUG.test(values.slug)) {
    errors.push('La dirección solo admite minúsculas sin acentos, números y guiones.');
  } else {
    const taken = await env.DB.prepare('SELECT id FROM products WHERE slug = ?').bind(values.slug).first<{ id: string }>();
    if (taken && taken.id !== id) errors.push('Ya existe un producto con esa dirección.');
  }
  return { errors, price_cents: price_cents ?? null };
}

// La dirección se fija al salir de borrador: cambiarla rompería enlaces públicos
const slugLocked = (product: StoredProduct) => product.status !== 'draft';

async function createProduct({ env, session, nonce, form }: RequestContext) {
  const categories = await listCategories(env);
  const values = readValues(form);
  values.slug ||= slugify(values.name);
  const { errors, price_cents } = await validate(env, values, categories, null);
  if (errors.length) {
    return html(productFormPage(nonce, session.csrfToken, { product: null, values, categories, errors }), 422);
  }
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO products (id, slug, name, description, price_cents, category_id, featured) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, values.slug, values.name, values.description || null, price_cents, values.category_id, values.featured ? 1 : 0)
    .run();
  await audit(env, session.email, 'producto_creado', id);
  return redirect(`/products/${id}?guardado=1`);
}

async function updateProduct({ env, session, nonce, params, form }: RequestContext) {
  const product = await findProduct(env, params.id);
  if (!product) return notFound();
  const categories = await listCategories(env);
  const values = readValues(form);
  values.slug = slugLocked(product) ? product.slug : values.slug || slugify(values.name);
  const { errors, price_cents } = await validate(env, values, categories, product.id);
  if (errors.length) {
    return html(productFormPage(nonce, session.csrfToken, { product: { id: product.id, slugLocked: slugLocked(product) }, values, categories, errors }), 422);
  }
  // Solo los datos del formulario: estado, portada, moneda y archivado no se tocan desde acá
  await env.DB.prepare(`UPDATE products SET slug = ?, name = ?, description = ?, price_cents = ?, category_id = ?, featured = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(values.slug, values.name, values.description || null, price_cents, values.category_id, values.featured ? 1 : 0, product.id)
    .run();
  await audit(env, session.email, 'producto_editado', product.id);
  return redirect(`/products/${product.id}?guardado=1`);
}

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
  {
    method: 'POST',
    path: '/products',
    handler: createProduct,
  },
  // Antes que /products/:id: si no, "new" se tomaría como un identificador
  {
    method: 'GET',
    path: '/products/new',
    handler: async ({ env, session, nonce }) => {
      const values = { name: '', slug: '', description: '', price: '', category_id: '', featured: false };
      return html(productFormPage(nonce, session.csrfToken, { product: null, values, categories: await listCategories(env) }));
    },
  },
  {
    method: 'GET',
    path: '/products/:id',
    handler: async ({ env, url, session, nonce, params }) => {
      const product = await findProduct(env, params.id);
      if (!product) return notFound();
      return html(productFormPage(nonce, session.csrfToken, {
        product: { id: product.id, slugLocked: slugLocked(product) },
        values: storedValues(product),
        categories: await listCategories(env),
        saved: url.searchParams.get('guardado') === '1',
      }));
    },
  },
  {
    method: 'POST',
    path: '/products/:id',
    handler: updateProduct,
  },
];
