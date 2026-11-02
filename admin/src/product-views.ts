import { escapeHtml, panelPage } from './views.ts';
import type { ProductRow, ProductState } from './products.ts';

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
<td>${escapeHtml(product.name)}</td>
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
    `<h1>Productos</h1>
<nav class="filters" aria-label="Filtrar por estado">${FILTERS.map(([value, label]) => `<a href="/products${value ? `?estado=${value}` : ''}"${value === filter ? ' aria-current="true"' : ''}>${label}</a>`).join('')}</nav>
${products.length
  ? `<table>
<thead><tr><th>Portada</th><th>Nombre</th><th>Categoría</th><th>Precio</th><th>Estado</th></tr></thead>
<tbody>${products.map(row).join('')}</tbody>
</table>`
  : '<p>No hay productos con este estado.</p>'}`,
  );
