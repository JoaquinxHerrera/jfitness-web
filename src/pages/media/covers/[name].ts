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
  const object = await env.MEDIA.get(`covers/${name}`);
  if (!object) return notFound();
  return new Response(object.body, {
    headers: {
      'content-type': type,
      'content-length': String(object.size),
      'x-content-type-options': 'nosniff',
      // Sin guardar copia: al despublicar, la portada deja de verse en la próxima carga
      'cache-control': 'no-cache',
    },
  });
};
