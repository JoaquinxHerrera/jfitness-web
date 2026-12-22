import { audit } from './auth.ts';
import { randomHex } from './crypto.ts';
import { addVersion, downloadPdf, IncompleteUpload, listFiles, MAX_PDF_BYTES, PDF_ERRORS, readPdf, storePdf } from './files.ts';
import { checkCover, isPanelCover, MAX_COVER_BYTES, removeCover, replaceCover, serveCover } from './media.ts';
import { archiveConfirmPage, productFormPage, productListPage, STATE_LABELS } from './product-views.ts';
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
  image: string | null;
  archived_at: string | null;
  has_file: number; // 1 si tiene un PDF marcado como actual, o si es un combo (entrega los PDFs que incluye)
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

// Archivado no es un valor de status: se guarda en archived_at, que manda sobre status. Status conserva
// el estado de publicación: un borrador archivado sigue en borrador y vuelve así al restaurarlo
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
  env.DB.prepare(`SELECT id, slug, name, description, price_cents, category_id, featured, status, image, archived_at,
    (EXISTS (SELECT 1 FROM product_files f WHERE f.product_id = products.id AND f.is_current = 1)
      OR EXISTS (SELECT 1 FROM bundle_items b WHERE b.bundle_id = products.id)) AS has_file
    FROM products WHERE id = ?`).bind(id).first<StoredProduct>();

const stateOf = (product: StoredProduct): ProductState => (product.archived_at ? 'archived' : product.status);

// Lo que le falta para venderse y entregarse. La tienda exige lo mismo salvo el PDF, que se
// necesita para la entrega
export function missingForPublish(product: Pick<StoredProduct, 'name' | 'description' | 'image' | 'price_cents'>, hasFile: boolean) {
  const missing: string[] = [];
  if (!product.name) missing.push('Nombre');
  if (!product.description) missing.push('Descripción');
  if (!isPanelCover(product.image)) missing.push('Portada');
  if (product.price_cents === null || product.price_cents <= 0) missing.push('Precio mayor a cero');
  if (!hasFile) missing.push('PDF actual');
  return missing;
}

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

const CONFLICT = 'Esa acción no corresponde al estado actual del producto.';
const ARCHIVED = 'Este producto está archivado. Restauralo para poder editarlo.';
const DONE: Record<string, string> = {
  publicado: 'Producto publicado. Ya se ve en la tienda.',
  despublicado: 'Producto despublicado.',
  archivado: 'Producto archivado.',
  restaurado: 'Producto restaurado.',
  portada: 'Portada guardada.',
  'portada-quitada': 'Portada quitada.',
  pdf: 'PDF guardado.',
};
const COVER_PUBLISHED = 'Un producto publicado no puede quedar sin portada. Se puede reemplazar, no quitar.';

interface EditOptions {
  values?: ProductValues;
  errors?: string[];
  notice?: string;
  status?: number;
}

async function showEdit({ env, session, nonce }: RequestContext, product: StoredProduct, { values, errors, notice, status = 200 }: EditOptions = {}) {
  const edited = {
    id: product.id,
    slugLocked: slugLocked(product),
    state: stateOf(product),
    image: product.image,
    files: await listFiles(env, product.id),
    missing: missingForPublish(product, Boolean(product.has_file)),
  };
  const page = productFormPage(nonce, session.csrfToken, { product: edited, values: values ?? storedValues(product), categories: await listCategories(env), errors, notice });
  return html(page, status);
}

async function updateProduct(context: RequestContext) {
  const { env, session, params, form } = context;
  const product = await findProduct(env, params.id);
  if (!product) return notFound();
  if (product.archived_at) return showEdit(context, product, { errors: [ARCHIVED], status: 409 });
  const categories = await listCategories(env);
  const values = readValues(form);
  values.slug = slugLocked(product) ? product.slug : values.slug || slugify(values.name);
  const { errors, price_cents } = await validate(env, values, categories, product.id);
  // Un publicado no puede quedar sin lo que la tienda necesita para mostrarlo
  if (product.status === 'published' && price_cents === null) errors.push('Un producto publicado necesita precio.');
  if (product.status === 'published' && !values.description) errors.push('Un producto publicado necesita descripción.');
  if (errors.length) return showEdit(context, product, { values, errors, status: 422 });
  // Solo los datos del formulario: estado, portada, moneda y archivado no se tocan desde acá
  await env.DB.prepare(`UPDATE products SET slug = ?, name = ?, description = ?, price_cents = ?, category_id = ?, featured = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(values.slug, values.name, values.description || null, price_cents, values.category_id, values.featured ? 1 : 0, product.id)
    .run();
  await audit(env, session.email, 'producto_editado', product.id);
  return redirect(`/products/${product.id}?guardado=1`);
}

// Cada cambio de estado se aplica solo desde los estados que nombra su condición. El cambio y su
// registro van en una misma transacción, y el registro solo se escribe si el cambio se aplicó
const STATE_CHANGES = {
  unpublish: {
    action: 'producto_despublicado',
    done: 'despublicado',
    sql: `UPDATE products SET status = 'unpublished', updated_at = datetime('now') WHERE id = ? AND status = 'published' AND archived_at IS NULL`,
  },
  // Archivar despublica: un archivado nunca queda publicado. Un borrador sigue siendo borrador
  archive: {
    action: 'producto_archivado',
    done: 'archivado',
    sql: `UPDATE products SET archived_at = datetime('now'), status = CASE WHEN status = 'published' THEN 'unpublished' ELSE status END, updated_at = datetime('now') WHERE id = ? AND archived_at IS NULL`,
  },
  // Restaurar nunca publica: si figuraba como publicado, vuelve despublicado
  restore: {
    action: 'producto_restaurado',
    done: 'restaurado',
    sql: `UPDATE products SET archived_at = NULL, status = CASE WHEN status = 'published' THEN 'unpublished' ELSE status END, updated_at = datetime('now') WHERE id = ? AND archived_at IS NOT NULL`,
  },
};

async function applyChange(env: Env, actor: string, id: string, action: string, statement: D1PreparedStatement) {
  const [result] = await env.DB.batch([
    statement,
    env.DB.prepare('INSERT INTO admin_audit_log (id, actor, action, detail) SELECT ?, ?, ?, ? WHERE changes() = 1').bind(randomHex(16), actor, action, id),
  ]);
  return result.meta.changes === 1;
}

const changeState = (env: Env, actor: string, id: string, { action, sql }: { action: string; sql: string }) =>
  applyChange(env, actor, id, action, env.DB.prepare(sql).bind(id));

// Publica solo si el producto sigue sin archivar, en borrador o despublicado, con los mismos datos que
// se revisaron y con un PDF actual: si algo cambió en el medio, no se publica
const PUBLISH_SQL = `UPDATE products SET status = 'published', updated_at = datetime('now')
  WHERE id = ? AND archived_at IS NULL AND status IN ('draft', 'unpublished')
    AND name IS ? AND description IS ? AND image IS ? AND price_cents IS ?
    AND (EXISTS (SELECT 1 FROM product_files f WHERE f.product_id = products.id AND f.is_current = 1)
      OR EXISTS (SELECT 1 FROM bundle_items b WHERE b.bundle_id = products.id))`;

const stateChange = (name: keyof typeof STATE_CHANGES) => async (context: RequestContext) => {
  const { env, session, nonce, params, form } = context;
  const product = await findProduct(env, params.id);
  if (!product) return notFound();
  // Archivar pide confirmación: solo la página de confirmación envía este campo
  if (name === 'archive' && form?.get('confirm') !== 'si') return html(archiveConfirmPage(nonce, session.csrfToken, product), 422);
  if (!(await changeState(env, session.email, product.id, STATE_CHANGES[name]))) {
    return showEdit(context, (await findProduct(env, product.id))!, { errors: [CONFLICT], status: 409 });
  }
  return redirect(`/products/${product.id}?hecho=${STATE_CHANGES[name].done}`);
};

async function publishProduct(context: RequestContext) {
  const product = await findProduct(context.env, context.params.id);
  if (!product) return notFound();
  const state = stateOf(product);
  if (state !== 'draft' && state !== 'unpublished') return showEdit(context, product, { errors: [CONFLICT], status: 409 });
  const missing = missingForPublish(product, Boolean(product.has_file));
  if (missing.length) return showEdit(context, product, { errors: [`Para publicar falta: ${missing.join(', ')}.`], status: 422 });
  const statement = context.env.DB.prepare(PUBLISH_SQL).bind(product.id, product.name, product.description, product.image, product.price_cents);
  if (!(await applyChange(context.env, context.session.email, product.id, 'producto_publicado', statement))) {
    return showEdit(context, (await findProduct(context.env, product.id))!, { errors: [CONFLICT], status: 409 });
  }
  return redirect(`/products/${product.id}?hecho=publicado`);
}

const archivedCover = (context: RequestContext, product: StoredProduct) => showEdit(context, product, { errors: [ARCHIVED], status: 409 });

// Subir o reemplazar la portada. El archivo se revisa antes de guardar nada; un archivado no cambia
async function uploadCover(context: RequestContext) {
  const { env, session, params, form } = context;
  const product = await findProduct(env, params.id);
  if (!product) return notFound();
  if (product.archived_at) return archivedCover(context, product);
  const check = await checkCover(form?.get('cover'));
  if (!check.ok) return showEdit(context, product, { errors: [check.error], status: 422 });
  if (!(await replaceCover(env, session.email, product.id, product.image, check.type, check.bytes))) {
    return showEdit(context, (await findProduct(env, product.id))!, { errors: [CONFLICT], status: 409 });
  }
  return redirect(`/products/${product.id}?hecho=portada`);
}

async function deleteCover(context: RequestContext) {
  const { env, session, params } = context;
  const product = await findProduct(env, params.id);
  if (!product) return notFound();
  if (product.archived_at) return archivedCover(context, product);
  if (product.status === 'published') return showEdit(context, product, { errors: [COVER_PUBLISHED], status: 409 });
  if (!product.image || !(await removeCover(env, session.email, product.id, product.image))) {
    return showEdit(context, (await findProduct(env, product.id))!, { errors: [CONFLICT], status: 409 });
  }
  return redirect(`/products/${product.id}?hecho=portada-quitada`);
}

// Subir un PDF. Lo envía el script de la edición: el cuerpo es el archivo tal cual y la respuesta es
// JSON. Nombre, tipo, tamaño y firma se revisan antes de guardar nada; un archivado no cambia
const pdfError = (error: string, status: number) => Response.json({ error }, { status });

async function uploadPdf(context: RequestContext) {
  const { env, session, params, request } = context;
  const product = await findProduct(env, params.id);
  if (!product) return notFound();
  if (product.archived_at) return pdfError(ARCHIVED, 409);
  const upload = await readPdf(request);
  if (!upload.ok) return pdfError(upload.error, upload.status);
  try {
    if (!(await addVersion(env, session.email, product.id, upload.fileName, upload.size, (key) => storePdf(env, key, upload)))) return pdfError(CONFLICT, 409);
  } catch (error) {
    if (error instanceof IncompleteUpload) return pdfError(PDF_ERRORS.incomplete, 400);
    throw error;
  }
  return Response.json({ location: `/products/${product.id}?hecho=pdf` });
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
    handler: async (context) => {
      const product = await findProduct(context.env, context.params.id);
      if (!product) return notFound();
      const { searchParams } = context.url;
      const done = searchParams.get('hecho') ?? '';
      const notice = searchParams.get('guardado') === '1' ? 'Cambios guardados.' : Object.hasOwn(DONE, done) ? DONE[done] : '';
      return showEdit(context, product, { notice });
    },
  },
  {
    method: 'POST',
    path: '/products/:id',
    handler: updateProduct,
  },
  {
    method: 'GET',
    path: '/products/:id/archive',
    handler: async ({ env, session, nonce, params }) => {
      const product = await findProduct(env, params.id);
      if (!product) return notFound();
      if (product.archived_at) return redirect(`/products/${product.id}`);
      return html(archiveConfirmPage(nonce, session.csrfToken, product));
    },
  },
  { method: 'POST', path: '/products/:id/publish', handler: publishProduct },
  { method: 'POST', path: '/products/:id/unpublish', handler: stateChange('unpublish') },
  { method: 'POST', path: '/products/:id/archive', handler: stateChange('archive') },
  { method: 'POST', path: '/products/:id/restore', handler: stateChange('restore') },
  // El límite deja lugar a la portada más grande y al resto del formulario
  { method: 'POST', path: '/products/:id/cover', maxBody: MAX_COVER_BYTES + 64 * 1024, handler: uploadCover },
  { method: 'POST', path: '/products/:id/cover/remove', handler: deleteCover },
  // El límite es el del PDF: el cuerpo es solo el archivo
  { method: 'POST', path: '/products/:id/pdf', maxBody: MAX_PDF_BYTES, handler: uploadPdf },
  {
    method: 'GET',
    path: '/products/:id/files/:file',
    handler: async ({ env, params }) => (await downloadPdf(env, params.id, params.file)) ?? notFound(),
  },
  {
    method: 'GET',
    path: '/media/covers/:name',
    handler: async ({ env, params }) => (await serveCover(env, params.name)) ?? notFound(),
  },
];
