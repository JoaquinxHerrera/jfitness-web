import { env } from 'cloudflare:workers';
import { defineMiddleware } from 'astro:middleware';
import { loadSiteData } from './lib/db';
import { privateStoreResponse } from './lib/private-store';

export const onRequest = defineMiddleware(async (context, next) => {
  // Cierre privado (etapa G): antes de cualquier lectura de D1
  const closed = await privateStoreResponse(context.request, env);
  if (closed) return closed;
  // Una sola dirección por página: /productos/ redirige a /productos (301), con sus parámetros. La
  // dirección nueva se arma absoluta sobre el mismo dominio, así "//otro.sitio/" nunca sale del sitio
  const { method } = context.request;
  const url = new URL(context.request.url);
  if ((method === 'GET' || method === 'HEAD') && url.pathname.length > 1 && url.pathname.endsWith('/')) {
    const path = '/' + url.pathname.replace(/^\/+|\/+$/g, '');
    return new Response(null, { status: 301, headers: { location: `${url.origin}${path}${url.search}` } });
  }
  context.locals.site = await loadSiteData(env.DB);
  return next();
});
