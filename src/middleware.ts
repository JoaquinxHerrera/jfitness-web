import { env } from 'cloudflare:workers';
import { defineMiddleware } from 'astro:middleware';
import { loadSiteData } from './lib/db';
import { privateStoreResponse } from './lib/private-store';

export const onRequest = defineMiddleware(async (context, next) => {
  // Cierre privado (etapa G): antes de cualquier lectura de D1
  const closed = await privateStoreResponse(context.request, env);
  if (closed) return closed;
  context.locals.site = await loadSiteData(env.DB);
  return next();
});
