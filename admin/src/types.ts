export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  MEDIA: R2Bucket;
  AUTH_MODE?: string;
  LOCAL_DEV_MARKER?: string;
  ADMIN_EMAIL?: string;
  ADMIN_PASSWORD_HASH?: string;
  ADMIN_PASSWORD_SALT?: string;
  SESSION_SECRET?: string;
  // Reconciliación de pagos (Cron, etapa B del MVP). El token es secreto: va en admin/.dev.vars
  MP_ACCESS_TOKEN?: string;
  MP_COLLECTOR_ID?: string;
  // Solo pruebas: API simulada en 127.0.0.1 (cualquier otro valor se ignora)
  MP_API_BASE?: string;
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
  handler: (context: RequestContext) => Promise<Response> | Response;
}
