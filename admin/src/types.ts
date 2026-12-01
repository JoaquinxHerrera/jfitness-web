export interface Env {
  DB: D1Database;
  // Workers KV: PDFs (FILES) y portadas (MEDIA)
  FILES: KVNamespace;
  MEDIA: KVNamespace;
  // 'local' (solo 127.0.0.1, con contraseña) o 'access' (producción, detrás de Cloudflare Access)
  AUTH_MODE?: string;
  LOCAL_DEV_MARKER?: string;
  // Operación local contra D1 y KV de producción (admin/wrangler.operacion.jsonc, etapa G): bloquea las
  // acciones sobre pedidos y el Cron, y exige que no haya secretos de producción en el entorno
  OPERACION_LOCAL?: string;
  // Cloudflare Access (etapa E1): dominio del equipo (https://<equipo>.cloudflareaccess.com), AUD de la
  // aplicación, emails permitidos (separados por coma) y dirección del panel. No son secretos
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_ACCESS_EMAILS?: string;
  ADMIN_HOST?: string;
  // Solo pruebas: claves públicas simuladas en 127.0.0.1 (cualquier otro valor se ignora)
  ACCESS_CERTS_URL?: string;
  ADMIN_EMAIL?: string;
  ADMIN_PASSWORD_HASH?: string;
  ADMIN_PASSWORD_SALT?: string;
  SESSION_SECRET?: string;
  // Reconciliación de pagos (Cron, etapa B del MVP). El token es secreto: va en admin/.dev.vars
  MP_ACCESS_TOKEN?: string;
  MP_COLLECTOR_ID?: string;
  // Solo pruebas: API simulada en 127.0.0.1 (cualquier otro valor se ignora)
  MP_API_BASE?: string;
  // Emails de acceso desde el Cron (etapa D2.2). La clave es secreta: va en admin/.dev.vars.
  // ACCESS_TOKEN_SECRET tiene que ser el mismo de la tienda, o los enlaces no valen
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  STORE_URL?: string;
  ACCESS_TOKEN_SECRET?: string;
  // Solo pruebas: Resend simulado en 127.0.0.1 (cualquier otro valor se ignora)
  RESEND_API_BASE?: string;
}

export interface Session {
  email: string;
  csrfToken: string;
  expiresAt: number;
}

export interface RequestContext {
  request: Request;
  env: Env;
  url: URL;
  session: Session;
  nonce: string;
  params: Record<string, string>;
  form: FormData | null;
}

export interface Route {
  method: string;
  path: string; // un tramo ":nombre" toma ese valor de la dirección, sin cruzar "/"
  maxBody?: number; // tamaño máximo de una escritura, en bytes
  // Acción sobre pedidos, accesos de compradores o pagos: bloqueada en la operación local (OPERACION_LOCAL).
  // Toda ruta POST nueva tiene que clasificarse: la prueba de la lista cerrada falla si no
  orders?: true;
  handler: (context: RequestContext) => Promise<Response> | Response;
}
