import type { ProductFile } from './files.ts';
import { isPanelCover } from './media.ts';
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
  `<div class="cover">${image && isPanelCover(image) ? `<img src="${escapeHtml(image)}" alt="">` : 'Sin portada'}</div>`;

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

export interface EditedProduct {
  id: string;
  slugLocked: boolean;
  state: ProductState;
  image: string | null;
  files: ProductFile[]; // versiones del PDF, de la más nueva a la más vieja
  missing: string[]; // lo que le falta para publicarse
}

interface ProductForm {
  product: EditedProduct | null; // null al crear
  values: ProductValues;
  categories: Category[];
  errors?: string[];
  notice?: string;
}

const actionForm = (id: string, csrf: string, action: string, label: string) =>
  `<form method="post" action="/products/${encodeURIComponent(id)}/${action}"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">${label}</button></form>`;

// Portada: vista previa y, salvo en un archivado, subir o reemplazar. Quitarla no se ofrece en un
// publicado, que no puede quedar sin portada
function coverSection(product: EditedProduct, csrf: string) {
  const id = encodeURIComponent(product.id);
  const uploaded = product.image && isPanelCover(product.image) ? product.image : null;
  const preview = uploaded
    ? `<div class="cover large"><img src="${escapeHtml(uploaded)}" alt="Portada actual"></div>`
    : `<div class="cover large">Sin portada</div>${product.image ? '<p>La portada anterior no se subió desde el panel y no cuenta para publicar: subila de nuevo.</p>' : ''}`;
  let actions = '<p>Restauralo para cambiar la portada.</p>';
  if (product.state !== 'archived') {
    const remove = !product.image
      ? ''
      : product.state === 'published'
        ? '<p>Un producto publicado no puede quedar sin portada: se puede reemplazar, no quitar.</p>'
        : `<div class="actions">${actionForm(product.id, csrf, 'cover/remove', 'Quitar portada')}</div>`;
    actions = `<form class="cover-form" method="post" action="/products/${id}/cover" enctype="multipart/form-data">
<input type="hidden" name="csrf" value="${csrf}">
<label>Imagen<small>JPEG, PNG o WebP, hasta 2 MB.</small><input type="file" name="cover" accept="image/jpeg,image/png,image/webp" required></label>
<button type="submit">${uploaded ? 'Reemplazar portada' : 'Subir portada'}</button>
</form>
${remove}`;
  }
  return `<section class="status" aria-labelledby="portada">
<h2 id="portada">Portada</h2>
${preview}
${actions}
</section>`;
}

const formatSize = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;

// PDF: historial de versiones con su descarga y, salvo en un archivado, subir una versión nueva. La
// subida la hace el script del panel, que envía el archivo tal cual: sin él, el formulario no envía nada
function pdfSection(product: EditedProduct, csrf: string) {
  const id = encodeURIComponent(product.id);
  const versions = product.files.length
    ? `<ul class="files">${product.files.map((file) => `<li><strong>Versión ${file.version}</strong>${file.is_current ? ' <span class="state published">Actual</span>' : ''}
<span>${escapeHtml(file.file_name)} · ${formatSize(file.size_bytes)} · ${escapeHtml(file.created_at)}</span>
<a href="/products/${id}/files/${encodeURIComponent(file.id)}">Descargar</a></li>`).join('\n')}</ul>`
    : '<p>Todavía no tiene PDF.</p>';
  const actions = product.state === 'archived'
    ? '<p>Restauralo para cambiar el PDF.</p>'
    : `<form class="pdf-form" data-action="/products/${id}/pdf" data-csrf="${csrf}">
<label>Archivo<small>PDF de hasta 20 MB. Las versiones anteriores se conservan.</small><input type="file" name="pdf" accept="application/pdf,.pdf" required></label>
<button type="submit">${product.files.length ? 'Subir nueva versión' : 'Subir PDF'}</button>
<p class="pdf-status" role="status"></p>
</form>`;
  return `<section class="status" aria-labelledby="pdf">
<h2 id="pdf">PDF</h2>
${versions}
${actions}
</section>`;
}

function statusSection(product: EditedProduct, csrf: string) {
  const id = encodeURIComponent(product.id);
  const archive = `<a class="button secondary" href="/products/${id}/archive">Archivar</a>`;
  const body = {
    draft: null,
    unpublished: null,
    published: `<div class="actions">${actionForm(product.id, csrf, 'unpublish', 'Despublicar')}${archive}</div>`,
    archived: `<p>Este producto está archivado: no se muestra en la tienda y no se puede editar. Conserva sus archivos y su historial.</p>
<div class="actions">${actionForm(product.id, csrf, 'restore', 'Restaurar')}</div>`,
  }[product.state] ?? (product.missing.length
    ? `<p>Para publicar falta:</p>
<ul class="missing">${product.missing.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
<div class="actions"><form method="post" action="/products/${id}/publish"><input type="hidden" name="csrf" value="${csrf}"><button type="submit" disabled>Publicar</button></form>${archive}</div>`
    : `<p>Tiene todo lo necesario para publicarse. Al publicarlo aparece en la tienda.</p>
<div class="actions">${actionForm(product.id, csrf, 'publish', 'Publicar')}${archive}</div>`);
  return `<section class="status" aria-labelledby="estado">
<h2 id="estado">Estado</h2>
<p><span class="state ${product.state}">${STATE_LABELS[product.state]}</span></p>
${body}
</section>`;
}

export const productFormPage = (nonce: string, csrf: string, { product, values, categories, errors = [], notice = '' }: ProductForm) => {
  const title = product ? 'Editar producto' : 'Nuevo producto';
  // Un archivado se muestra solo para lectura: para editarlo hay que restaurarlo
  const readOnly = product?.state === 'archived';
  const options = categories.map(({ id, name }) => `<option value="${escapeHtml(id)}"${id === values.category_id ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('');
  return panelPage(
    title,
    nonce,
    csrf,
    '/products',
    `<p><a href="/products">Volver a productos</a></p>
<h1>${title}</h1>
${notice ? `<p class="saved" role="status">${escapeHtml(notice)}</p>` : ''}
${errors.length ? `<ul class="error" role="alert">${errors.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
<form class="product-form" method="post" action="/products${product ? `/${encodeURIComponent(product.id)}` : ''}">
<input type="hidden" name="csrf" value="${csrf}">
<fieldset${readOnly ? ' disabled' : ''}>
<label>Nombre<input name="name" value="${escapeHtml(values.name)}" maxlength="120" required></label>
<label>Dirección en la tienda<small>${product?.slugLocked ? 'Queda fija porque el producto ya salió de borrador.' : 'Si la dejás vacía se arma con el nombre.'}</small><input name="slug" value="${escapeHtml(values.slug)}" maxlength="80"${product?.slugLocked ? ' readonly' : ''}></label>
<label>Descripción<textarea name="description" rows="6" maxlength="5000">${escapeHtml(values.description)}</textarea></label>
<label>Precio en pesos<small>Puede quedar vacío mientras sea un borrador.</small><input name="price" value="${escapeHtml(values.price)}" inputmode="decimal" placeholder="12.500,50"></label>
<label>Categoría<select name="category_id" required><option value="">Elegir</option>${options}</select></label>
<label class="check"><input type="checkbox" name="featured"${values.featured ? ' checked' : ''}>Destacar en la tienda</label>
</fieldset>
${readOnly ? '' : `<button type="submit">${product ? 'Guardar cambios' : 'Crear producto'}</button>`}
</form>
${product ? coverSection(product, csrf) : ''}
${product ? pdfSection(product, csrf) : ''}
${product ? statusSection(product, csrf) : ''}`,
  );
};

export const archiveConfirmPage = (nonce: string, csrf: string, product: { id: string; name: string }) => {
  const id = encodeURIComponent(product.id);
  return panelPage(
    'Archivar producto',
    nonce,
    csrf,
    '/products',
    `<div class="confirm">
<p><a href="/products/${id}">Volver al producto</a></p>
<h1>Archivar producto</h1>
<p>¿Archivar «${escapeHtml(product.name)}»? Deja de mostrarse en la tienda y en el listado de activos. Conserva sus archivos y su historial, y se puede restaurar.</p>
<div class="actions">
<form method="post" action="/products/${id}/archive"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="confirm" value="si"><button type="submit">Archivar</button></form>
<a class="button secondary" href="/products/${id}">Cancelar</a>
</div>
</div>`,
  );
};
