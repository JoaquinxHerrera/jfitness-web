import { escapeHtml, panelPage } from './views.ts';
import type { Category, ProductRow, ProductState, ProductValues } from './products.ts';

export const STATE_LABELS: Record<ProductState, string> = {
  draft: 'Borrador',
  published: 'Publicado',
  unpublished: 'Despublicado',
  archived: 'Archivado',
};

const FILTERS: [string, string][] = [['', 'Activos'], ...Object.entries(STATE_LABELS)];

const formatPrice = (cents: number | null, currency: string) =>
  cents === null ? 'Sin precio' : new Intl.NumberFormat('es-AR', { style: 'currency', currency }).format(cents / 100);

// Solo las portadas subidas al panel se pueden mostrar: el panel no sirve los archivos de la tienda
const cover = (image: string | null) =>
  `<div class="cover">${image?.startsWith('/media/') ? `<img src="${escapeHtml(image)}" alt="">` : 'Sin portada'}</div>`;

const row = (product: ProductRow) => `<tr>
<td>${cover(product.image)}</td>
<td><a href="/products/${encodeURIComponent(product.id)}">${escapeHtml(product.name)}</a></td>
<td>${escapeHtml(product.category_name)}</td>
<td>${formatPrice(product.price_cents, product.currency)}</td>
<td><span class="state ${product.state}">${STATE_LABELS[product.state]}</span></td>
</tr>`;

export const productListPage = (nonce: string, csrf: string, products: ProductRow[], filter: string) =>
  panelPage(
    'Productos',
    nonce,
    csrf,
    '/products',
    `<div class="heading"><h1>Productos</h1><a class="button" href="/products/new">Nuevo producto</a></div>
<nav class="filters" aria-label="Filtrar por estado">${FILTERS.map(([value, label]) => `<a href="/products${value ? `?estado=${value}` : ''}"${value === filter ? ' aria-current="true"' : ''}>${label}</a>`).join('')}</nav>
${products.length
  ? `<table>
<thead><tr><th>Portada</th><th>Nombre</th><th>Categoría</th><th>Precio</th><th>Estado</th></tr></thead>
<tbody>${products.map(row).join('')}</tbody>
</table>`
  : '<p>No hay productos con este estado.</p>'}`,
  );

interface ProductForm {
  product: { id: string; slugLocked: boolean } | null; // null al crear
  values: ProductValues;
  categories: Category[];
  errors?: string[];
  saved?: boolean;
}

export const productFormPage = (nonce: string, csrf: string, { product, values, categories, errors = [], saved = false }: ProductForm) => {
  const title = product ? 'Editar producto' : 'Nuevo producto';
  const options = categories.map(({ id, name }) => `<option value="${escapeHtml(id)}"${id === values.category_id ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('');
  return panelPage(
    title,
    nonce,
    csrf,
    '/products',
    `<p><a href="/products">Volver a productos</a></p>
<h1>${title}</h1>
${saved ? '<p class="saved" role="status">Cambios guardados.</p>' : ''}
${errors.length ? `<ul class="error" role="alert">${errors.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
<form class="product-form" method="post" action="/products${product ? `/${encodeURIComponent(product.id)}` : ''}">
<input type="hidden" name="csrf" value="${csrf}">
<label>Nombre<input name="name" value="${escapeHtml(values.name)}" maxlength="120" required></label>
<label>Dirección en la tienda<small>${product?.slugLocked ? 'Queda fija porque el producto ya salió de borrador.' : 'Si la dejás vacía se arma con el nombre.'}</small><input name="slug" value="${escapeHtml(values.slug)}" maxlength="80"${product?.slugLocked ? ' readonly' : ''}></label>
<label>Descripción<textarea name="description" rows="6" maxlength="5000">${escapeHtml(values.description)}</textarea></label>
<label>Precio en pesos<small>Puede quedar vacío mientras sea un borrador.</small><input name="price" value="${escapeHtml(values.price)}" inputmode="decimal" placeholder="12.500,50"></label>
<label>Categoría<select name="category_id" required><option value="">Elegir</option>${options}</select></label>
<label class="check"><input type="checkbox" name="featured"${values.featured ? ' checked' : ''}>Destacar en la tienda</label>
<button type="submit">${product ? 'Guardar cambios' : 'Crear producto'}</button>
</form>`,
  );
};
