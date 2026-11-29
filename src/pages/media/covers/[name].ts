// Portadas de los productos a la venta. Se sirven desde el depósito de imágenes solo si el nombre
// tiene la forma que genera el panel y es la portada actual de un producto publicado: la de un
// borrador, un despublicado, un archivado o una reemplazada no se entrega. La tienda nunca lee el
// depósito de PDFs.
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { coverType, isPublishedCover } from '../../../lib/catalog';

const notFound = () => new Response('No encontrado', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export const GET: APIRoute = async ({ params, locals }) => {
  const name = params.name ?? '';
  const type = coverType(name);
  if (!type || !isPublishedCover(locals.site, name)) return notFound();
  // Workers KV: el contenido por partes y, como metadato, el tamaño que guardó el panel
  const stored = await env.MEDIA.getWithMetadata<{ size?: unknown }>(`covers/${name}`, { type: 'stream' });
  if (!stored.value) return notFound();
  const headers = new Headers({
    'content-type': type,
    'x-content-type-options': 'nosniff',
    // Sin guardar copia: al despublicar, la portada deja de verse en la próxima carga
    'cache-control': 'no-cache',
  });
  const size = stored.metadata?.size;
  if (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0) headers.set('content-length', String(size));
  return new Response(stored.value, { headers });
};
