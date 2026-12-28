import { audit, clearCookie, destroySession, SESSION_COOKIE } from './auth.ts';
import { codeRoutes } from './codes.ts';
import { funnelRoutes } from './funnel.ts';
import { orderRoutes } from './orders.ts';
import { panelCounts } from './orders-data.ts';
import { countActiveProducts, productRoutes } from './products.ts';
import { homePage } from './views.ts';
import type { Route } from './types.ts';
import { withdrawalRoutes } from './withdrawals.ts';

// Únicas rutas sin sesión. Agregar una acá debe ser una decisión deliberada: la prueba
// "lista cerrada de rutas públicas" falla si cambia.
export const PUBLIC_ROUTES = ['GET /login', 'POST /login'];

// Toda ruta registrada acá ya pasó por la validación de sesión y de CSRF en index.ts.
export const protectedRoutes: Route[] = [
  {
    method: 'GET',
    path: '/',
    handler: async ({ env, session, nonce }) =>
      new Response(homePage(nonce, session.email, session.csrfToken, await countActiveProducts(env), await panelCounts(env.DB)), {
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
      // Con Access también se cierra su sesión (ruta propia de Access en el dominio del panel)
      const location = env.AUTH_MODE === 'access' ? '/cdn-cgi/access/logout' : '/login';
      return new Response(null, {
        status: 303,
        headers: { location, 'set-cookie': clearCookie(SESSION_COOKIE) },
      });
    },
  },
  ...productRoutes,
  // Panel mínimo (etapas E2 a E4): pedidos, revisión, avisos, emails y acciones de acceso
  ...orderRoutes,
  // Botón de arrepentimiento: solicitudes recibidas, solo lectura
  ...withdrawalRoutes,
  // Códigos de descuento: alta y desactivación (no tocan pedidos ni pagos)
  ...codeRoutes,
  // Embudo: visitas, carrito y pagos por día y producto, solo lectura
  ...funnelRoutes,
];
