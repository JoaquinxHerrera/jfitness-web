// Descarga de un PDF comprado (MVP, etapa C). La dirección no lleva credenciales: el pedido tiene que
// estar en la cookie con una credencial válida, y downloads.ts decide con la base. Ante cualquier
// fallo, 404 sin ningún byte del archivo.
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { COOKIE_NAME, privateHeaders, readCookie, validCredentials, validSecret } from '../../../lib/access';
import { openDownload } from '../../../lib/downloads';

export const prerender = false;

export const GET: APIRoute = async ({ params, cookies }) => {
  const notFound = (status = 404) => {
    const headers = new Headers({ 'content-type': 'text/plain; charset=utf-8' });
    privateHeaders(headers);
    return new Response(status === 503 ? 'Las descargas no están disponibles por ahora.' : 'No encontrado.', { status, headers });
  };
  const secret = env.ACCESS_TOKEN_SECRET;
  if (!validSecret(secret)) return notFound(503);
  const orderId = params.pedido ?? '';
  const entry = readCookie(cookies.get(COOKIE_NAME)?.value).find((item) => item.slice(0, 32) === orderId);
  if (!entry || !(await validCredentials(env.DB, secret, [entry])).length) return notFound();
  const response = await openDownload(env.DB, env.FILES, orderId, params.producto ?? '');
  if (!response) return notFound();
  privateHeaders(response.headers);
  return response;
};

export const ALL: APIRoute = () => new Response(null, { status: 404 });
