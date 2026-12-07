// Sitemap dinámico: solo páginas comerciales indexables y fichas de productos a la venta (publicados
// con todos sus datos). Nunca el carrito, la compra, las descargas, Mis compras, lo legal ni borradores
import type { APIRoute } from 'astro';
import { absoluteUrl, sitemapPaths } from '../lib/seo';

const escapeXml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export const GET: APIRoute = ({ locals }) => {
  const urls = sitemapPaths(locals.site).map((path) => `  <url><loc>${escapeXml(absoluteUrl(path))}</loc></url>`);
  const xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...urls, '</urlset>', ''].join('\n');
  // Una hora de caché como máximo: un producto despublicado sale del sitemap en ese plazo
  return new Response(xml, { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
};
