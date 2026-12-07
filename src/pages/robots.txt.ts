// robots.txt propio: todo se puede rastrear (lo privado se excluye con noindex, que el buscador solo
// ve si puede entrar) salvo las rutas técnicas, y el sitemap. Cloudflare puede anteponerle sus
// "content signals" si están activas en el dominio
import type { APIRoute } from 'astro';
import { absoluteUrl } from '../lib/seo';

export const GET: APIRoute = () =>
  new Response(['User-agent: *', 'Disallow: /api/', '', `Sitemap: ${absoluteUrl('/sitemap.xml')}`, ''].join('\n'), {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
