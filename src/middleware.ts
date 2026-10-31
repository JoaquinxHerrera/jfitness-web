import { env } from 'cloudflare:workers';
import { defineMiddleware } from 'astro:middleware';
import { loadSiteData } from './lib/db';

export const onRequest = defineMiddleware(async (context, next) => {
  context.locals.site = await loadSiteData(env.DB);
  return next();
});
