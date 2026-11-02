import { audit, clearCookie, destroySession, SESSION_COOKIE } from './auth.ts';
import { countActiveProducts, productRoutes } from './products.ts';
import { homePage } from './views.ts';
import type { Route } from './types.ts';

// Únicas rutas sin sesión. Agregar una acá debe ser una decisión deliberada: la prueba
// "lista cerrada de rutas públicas" falla si cambia.
export const PUBLIC_ROUTES = ['GET /login', 'POST /login'];

// Toda ruta registrada acá ya pasó por la validación de sesión y de CSRF en index.ts.
export const protectedRoutes: Route[] = [
  {
    method: 'GET',
    path: '/',
    handler: async ({ env, session, nonce }) =>
      new Response(homePage(nonce, session.email, session.csrfToken, await countActiveProducts(env)), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
  },
  {
    method: 'GET',
    path: '/api/session',
    handler: ({ session }) => Response.json({ email: session.email, expiresAt: session.expiresAt }),
  },
  {
    method: 'POST',
    path: '/logout',
    handler: async ({ request, env, session }) => {
      await destroySession(request, env);
      await audit(env, session.email, 'logout');
      return new Response(null, {
        status: 303,
        headers: { location: '/login', 'set-cookie': clearCookie(SESSION_COOKIE) },
      });
    },
  },
  ...productRoutes,
];
