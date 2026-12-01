import {
  audit,
  checkCredentials,
  clearCookie,
  clearFailures,
  createSession,
  isLocalAllowed,
  LOGIN_COOKIE,
  lockedUntil,
  newLoginToken,
  readSession,
  recordFailure,
  verifyLoginToken,
} from './auth.ts';
import { randomHex, safeEqual } from './crypto.ts';
// Cloudflare Access en producción (etapa E1)
import { accessConfig, verifyAccess } from './access.ts';
// Reconciliación de pagos (etapa B): la misma confirmación de la tienda, sin duplicarla
import { mercadoPagoConfig } from '../../src/lib/mercadopago.ts';
import { CALL_LIMIT, RUN_DEADLINE_MS, runReconciliation } from '../../src/lib/reconcile.ts';
// Emails de acceso (etapa D2.2): después de la reconciliación, con lo que sobre del presupuesto
import { emailConfig } from '../../src/lib/email.ts';
import { runEmailQueue } from '../../src/lib/email-queue.ts';
import { protectedRoutes, PUBLIC_ROUTES } from './routes.ts';
import type { Env, Route } from './types.ts';
import { loginPage } from './views.ts';

const LOCK_MESSAGE = 'Demasiados intentos. Probá de nuevo en unos minutos.';
const SAFE_METHODS = new Set(['GET', 'HEAD']);
const MAX_LOGIN_BODY = 4096;
const MAX_WRITE_BODY = 64 * 1024;

const json = (status: number, error: string) => Response.json({ error }, { status });

const html = (body: string, status = 200, cookie?: string) => {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
  if (cookie) headers.set('set-cookie', cookie);
  return new Response(body, { status, headers });
};

function secure(response: Response, nonce: string) {
  const result = new Response(response.body, response);
  const headers = result.headers;
  headers.set('cache-control', 'no-store');
  headers.set('x-robots-tag', 'noindex, nofollow');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-frame-options', 'DENY');
  // no-referrer haría que el navegador envíe Origin: null y se rechacen los formularios propios
  headers.set('referrer-policy', 'same-origin');
  // connect-src: solo el script de subida de PDF habla con el panel, nunca con otro sitio
  headers.set(
    'content-security-policy',
    `default-src 'none'; img-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; connect-src 'self'`,
  );
  return result;
}

// Sin sesión no se revela qué rutas existen: toda ruta recibe la misma respuesta
const unauthenticated = (url: URL, method: string) =>
  url.pathname.startsWith('/api/') || !SAFE_METHODS.has(method)
    ? json(401, 'No autorizado')
    : new Response(null, { status: 303, headers: { location: '/login' } });

const sameOrigin = (request: Request, url: URL) => request.headers.get('origin') === url.origin;

export function matchRoute(routes: Route[], method: string, pathname: string) {
  const parts = pathname.split('/');
  for (const route of routes) {
    const pattern = route.path.split('/');
    if (route.method !== method || pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const matches = pattern.every((piece, index) => {
      if (!piece.startsWith(':')) return piece === parts[index];
      params[piece.slice(1)] = parts[index];
      return parts[index] !== '';
    });
    if (matches) return { route, params };
  }
  return null;
}

async function showLogin(env: Env, nonce: string, message = '', status = 200) {
  const { token, cookie } = await newLoginToken(env);
  return html(loginPage(nonce, token, message), status, cookie);
}

async function submitLogin(request: Request, env: Env, nonce: string) {
  if (Number(request.headers.get('content-length') ?? MAX_LOGIN_BODY + 1) > MAX_LOGIN_BODY) return json(413, 'Pedido demasiado grande');
  const form = await request.formData();
  const field = (name: string) => String(form.get(name) ?? '');

  if (!(await verifyLoginToken(request, env, field('csrf')))) {
    await audit(env, 'anonimo', 'login_csrf_rechazado');
    return json(403, 'Solicitud rechazada');
  }
  if (await lockedUntil(env)) {
    await audit(env, 'anonimo', 'login_bloqueado');
    return showLogin(env, nonce, LOCK_MESSAGE, 429);
  }
  if (!(await checkCredentials(env, field('email'), field('password')))) {
    const locked = await recordFailure(env);
    await audit(env, 'anonimo', locked ? 'bloqueo_activado' : 'login_fallido');
    return showLogin(env, nonce, locked ? LOCK_MESSAGE : 'Email o contraseña incorrectos.', locked ? 429 : 401);
  }

  await clearFailures(env);
  const email = env.ADMIN_EMAIL!;
  await audit(env, email, 'login_exitoso');
  const headers = new Headers({ location: '/' });
  headers.append('set-cookie', await createSession(env, email));
  headers.append('set-cookie', clearCookie(LOGIN_COOKIE));
  return new Response(null, { status: 303, headers });
}

// Operación local (etapa G): el panel corre en 127.0.0.1 contra D1 y KV de producción. Sin estos
// secretos no puede mandar emails ni consultar Mercado Pago; si alguno aparece, no responde nada
const PRODUCTION_SECRETS = ['MP_ACCESS_TOKEN', 'RESEND_API_KEY', 'ACCESS_TOKEN_SECRET'] as const;
const unsafeLocalOperation = (env: Env) => Boolean(env.OPERACION_LOCAL) && PRODUCTION_SECRETS.some((name) => Boolean(env[name]));

export async function handleRequest(request: Request, env: Env, routes: Route[], nonce: string) {
  // 0. Operación local con secretos de producción en el entorno: configuración insegura, nada responde
  if (unsafeLocalOperation(env)) return json(500, 'Configuración insegura para la operación local');

  // 1. Entorno: sin modo válido no responde ninguna ruta, ni siquiera el inicio de sesión.
  // - 'access' (producción): el token de Cloudflare Access se valida completo en cada pedido; la única
  //   identidad es la que verifica Access, y no hay contraseña.
  // - 'local': solo en 127.0.0.1, con contraseña (sin cambios).
  // Cualquier otro caso, o una configuración incompleta, se rechaza
  let identity: string | null = null;
  if (env.AUTH_MODE === 'access') {
    const config = accessConfig(env);
    if (!config) return json(403, 'Acceso denegado');
    const verified = await verifyAccess(request, config);
    if (!verified.ok) {
      // Solo el motivo: nunca el token ni el email
      console.warn(JSON.stringify({ panel: 'acceso rechazado', motivo: verified.reason }));
      return json(403, 'Acceso denegado');
    }
    identity = verified.email;
  } else if (!isLocalAllowed(request, env)) return json(403, 'Acceso denegado');

  const url = new URL(request.url);
  const method = request.method === 'HEAD' ? 'GET' : request.method;

  // 2. Origen: ninguna escritura se acepta desde otro sitio
  if (!SAFE_METHODS.has(request.method) && !sameOrigin(request, url)) return json(403, 'Origen no permitido');

  // 3. Únicas rutas públicas. Con Access no hay formulario de contraseña: /login solo lleva al inicio
  const key = `${method} ${url.pathname}`;
  if (PUBLIC_ROUTES.includes(key)) {
    if (identity === null) return method === 'GET' ? showLogin(env, nonce) : submitLogin(request, env, nonce);
    if (method !== 'GET') return json(404, 'No encontrado');
  }

  // 4. Sesión: se valida antes de buscar la ruta, así lo desconocido también queda protegido. Con
  // Access, la sesión tiene que ser del mismo email que el token; si no hay, una lectura la crea y
  // vuelve a pedir la misma página (la sesión lleva el token CSRF de los formularios)
  const session = await readSession(request, env, identity ?? env.ADMIN_EMAIL ?? '');
  if (!session && identity !== null && SAFE_METHODS.has(request.method)) {
    await audit(env, identity, 'login_access');
    const target = key === 'GET /login' ? '/' : `${url.pathname}${url.search}`;
    const headers = new Headers({ location: target });
    headers.append('set-cookie', await createSession(env, identity));
    return new Response(null, { status: 303, headers });
  }
  if (!session) return unauthenticated(url, method);
  if (key === 'GET /login') return new Response(null, { status: 303, headers: { location: '/' } });

  const match = matchRoute(routes, method, url.pathname);
  let form: FormData | null = null;

  // 4b. Operación local: ninguna ruta marcada como acción sobre pedidos, accesos o pagos (reenviar,
  // revocar, bloquear ítems, restituir). Se decide por la ruta encontrada, no por el texto de la
  // dirección, y antes de leer el cuerpo; ver pedidos sigue permitido
  if (env.OPERACION_LOCAL && match?.route.orders) {
    await audit(env, session.email, 'operacion_local_bloqueada', match.route.path);
    return json(403, 'Bloqueado en la operación local');
  }

  // 5. Tamaño y CSRF: toda escritura autenticada necesita el token de la sesión.
  // El tamaño se revisa antes de leer el cuerpo, y el cuerpo se lee una sola vez
  if (!SAFE_METHODS.has(request.method)) {
    const declared = request.headers.get('content-length');
    const limit = match?.route.maxBody ?? MAX_WRITE_BODY;
    if (declared === null ? request.body !== null : !(Number(declared) <= limit)) return json(413, 'Pedido demasiado grande');
    if ((request.headers.get('content-type') ?? '').includes('form')) form = await request.formData().catch(() => null);
    const token = request.headers.get('x-csrf-token') ?? String(form?.get('csrf') ?? '');
    if (!(await safeEqual(token, session.csrfToken))) {
      await audit(env, session.email, 'csrf_rechazado', url.pathname);
      return json(403, 'Solicitud rechazada');
    }
  }

  // 6. Ruta
  if (!match) return json(404, 'No encontrado');
  return match.route.handler({ request, env, url, session, nonce, params: match.params, form });
}

export default {
  async fetch(request: Request, env: Env) {
    const nonce = randomHex(16);
    try {
      return secure(await handleRequest(request, env, protectedRoutes, nonce), nonce);
    } catch (error) {
      console.error('Error del panel', error instanceof Error ? error.message : 'desconocido');
      return secure(json(500, 'Error interno'), nonce);
    }
  },

  // Cron cada 15 minutos (admin/wrangler.jsonc). Primero la reconciliación de pagos; después, con las
  // llamadas que sobren de las 47 y antes de la misma hora límite, los emails de acceso. Sin
  // credenciales de Mercado Pago no se reconcilia; sin configuración de email no se manda nada
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    // La operación local nunca corre el Cron, aunque se pida con --test-scheduled
    if (env.OPERACION_LOCAL) {
      console.log(JSON.stringify({ cron: 'operación local: no se ejecuta' }));
      return;
    }
    const started = Date.now();
    const payments = mercadoPagoConfig(env);
    const email = emailConfig(env);
    if (!payments) console.log(JSON.stringify({ reconciliacion: 'sin credenciales de Mercado Pago: no se revisa nada' }));
    if (!email) console.log(JSON.stringify({ emails: 'sin configuración de email: no se manda nada' }));
    if (!payments && !email) return;
    ctx.waitUntil((async () => {
      let used = 0;
      if (payments) {
        try {
          used = (await runReconciliation(env.DB, payments)).calls;
        } catch (error) {
          // Sin saber cuántas llamadas usó, los emails esperan a la próxima corrida
          used = CALL_LIMIT;
          console.error('Error de la reconciliación', error instanceof Error ? error.message : 'desconocido');
        }
      }
      if (!email) return;
      try {
        await runEmailQueue(env.DB, email, { limit: CALL_LIMIT - used, deadline: started + RUN_DEADLINE_MS });
      } catch (error) {
        console.error('Error de los emails', error instanceof Error ? error.message : 'desconocido');
      }
    })());
  },
};
