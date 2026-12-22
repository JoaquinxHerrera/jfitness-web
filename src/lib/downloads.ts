// Descargas de compras (MVP, etapa C). Es el ÚNICO módulo de la tienda que lee product_files y el
// depósito privado de PDFs (junto con la ruta de descarga que lo llama); una prueba lo comprueba.
//
// Un archivo se entrega solo si se cumple todo, en el servidor y en cada descarga:
// - la cookie trae una credencial válida de ESE pedido (lo comprueba quien llama, con access.ts);
// - el pedido está 'paid' Y tiene al menos un pago vigente (misma definición que la confirmación);
// - el producto es un ítem de ese pedido y no está bloqueado, o viene dentro de un combo que lo es
//   (bundle_items, migración 0012: el combo entrega el PDF actual de cada producto que incluye);
// - el producto tiene un PDF actual. La clave del depósito sale de la base, nunca de la dirección.
// needs_review no se consulta: es una marca administrativa (MVP, sección 3).
import { VIGENTE } from './payments.ts';

const ORDER_ID = /^[0-9a-f]{32}$/;
const PRODUCT_ID = /^[a-z0-9-]{1,64}$/;

// Pedidos con derecho a descargar, dentro de los indicados. También lo usa el email (etapa D): solo se
// manda un enlace a un pedido que hoy tiene derecho a descargar
export const ENTITLED = `o.status = 'paid' AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND ${VIGENTE('p')})`;

export interface Download {
  orderId: string;
  productId: string;
  productName: string;
  fileName: string;
}

// Lo que se puede descargar de los pedidos de credenciales ya validadas
export async function listDownloads(db: D1Database, orderIds: string[]): Promise<Download[]> {
  const ids = orderIds.filter((id) => ORDER_ID.test(id));
  if (!ids.length) return [];
  // Cada ítem da su propio PDF o, si es un combo, el de cada producto incluido (con el nombre de ese
  // producto). Un mismo PDF aparece una sola vez por pedido
  const { results } = await db.prepare(`SELECT o.id AS order_id, COALESCE(b.product_id, i.product_id) AS product_id,
        MIN(CASE WHEN b.product_id IS NULL THEN i.product_name ELSE bp.name END) AS product_name, f.file_name, MIN(o.created_at) AS created_at
      FROM orders o
      JOIN order_items i ON i.order_id = o.id AND i.blocked = 0
      LEFT JOIN bundle_items b ON b.bundle_id = i.product_id
      LEFT JOIN products bp ON bp.id = b.product_id
      JOIN product_files f ON f.product_id = COALESCE(b.product_id, i.product_id) AND f.is_current = 1
      WHERE o.id IN (${ids.map(() => '?').join(', ')}) AND ${ENTITLED}
      GROUP BY o.id, COALESCE(b.product_id, i.product_id), f.file_name
      ORDER BY created_at DESC, product_name`)
    .bind(...ids).all<{ order_id: string; product_id: string; product_name: string; file_name: string }>();
  return results.map((row) => ({ orderId: row.order_id, productId: row.product_id, productName: row.product_name, fileName: row.file_name }));
}

// Nombre del archivo para Content-Disposition: solo caracteres seguros
const safeName = (name: string) => (name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'archivo') + (/\.pdf$/i.test(name) ? '' : '.pdf');

// Entrega el PDF actual de un producto de un pedido, o null. El pedido tiene que venir de una credencial
// ya validada. Un solo SELECT decide; el contador se suma recién con el archivo en mano
// El depósito es Workers KV: el PDF se lee por partes y su tamaño es el verificado al subirlo (size_bytes).
// Si KV todavía no ve la clave (versión recién subida), no se entrega ni se cuenta la descarga
export async function openDownload(db: D1Database, files: KVNamespace, orderId: string, productId: string) {
  if (!ORDER_ID.test(orderId) || !PRODUCT_ID.test(productId)) return null;
  // El producto es un ítem del pedido o viene dentro de un combo que lo es; la descarga se cuenta en ese
  // ítem (si están los dos, en el producto suelto)
  const row = await db.prepare(`SELECT i.id AS item_id, f.r2_key, f.file_name, f.size_bytes
      FROM orders o
      JOIN order_items i ON i.order_id = o.id AND i.blocked = 0
      LEFT JOIN bundle_items b ON b.bundle_id = i.product_id AND b.product_id = ?2
      JOIN product_files f ON f.product_id = ?2 AND f.is_current = 1
      WHERE o.id = ?1 AND (i.product_id = ?2 OR b.product_id IS NOT NULL) AND ${ENTITLED}
      ORDER BY (i.product_id = ?2) DESC
      LIMIT 1`)
    .bind(orderId, productId).first<{ item_id: string; r2_key: string; file_name: string; size_bytes: number }>();
  if (!row) return null;
  const body = await files.get(row.r2_key, { type: 'stream' });
  if (!body) return null;
  await db.prepare("UPDATE order_items SET download_count = download_count + 1, last_download_at = datetime('now') WHERE id = ?")
    .bind(row.item_id).run();
  const headers = new Headers({
    'content-type': 'application/pdf',
    'content-length': String(row.size_bytes),
    'content-disposition': `attachment; filename="${safeName(row.file_name)}"`,
  });
  return new Response(body, { status: 200, headers });
}
