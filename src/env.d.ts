/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    site: import('./lib/db').SiteData;
    // Contexto de la invocación que pone el adaptador de Cloudflare (waitUntil: etapa D2.2)
    cfContext: ExecutionContext;
  }
}

declare module 'cloudflare:workers' {
  export const env: {
    DB: D1Database;
    // Workers KV: PDFs (FILES) y portadas (MEDIA)
    FILES: KVNamespace;
    MEDIA: KVNamespace;
    // Mercado Pago (paso 11). El token es secreto: va en .dev.vars, nunca en el código
    MP_ACCESS_TOKEN?: string;
    // Número de la cuenta de Mercado Pago de la tienda (collector_id de sus pagos). No es secreto, pero
    // tiene que corresponder al token: se comprueba con scripts/verify-mp-account.mjs
    MP_COLLECTOR_ID?: string;
    // Clave secreta de avisos de Mercado Pago (etapa B): sin ella, todo aviso responde 401
    MP_WEBHOOK_SECRET?: string;
    // Credenciales de acceso a las compras (etapa C): al menos 32 bytes al azar, solo en .dev.vars y en
    // los secretos de Wrangler. Sin él, las descargas no están disponibles y el pago sigue igual
    ACCESS_TOKEN_SECRET?: string;
    // Google Analytics 4, Measurement Protocol (src/lib/ga4.ts): clave secreta, solo en los secretos de
    // Wrangler. Sin ella no se manda la compra desde el servidor y el pago sigue igual
    GA4_API_SECRET?: string;
    PUBLIC_SITE_URL?: string;
    // Solo pruebas: API simulada en 127.0.0.1 (cualquier otro valor se ignora)
    MP_API_BASE?: string;
    // Email de acceso (etapa D2.2). La clave de Resend es secreta: va en .dev.vars. Sin la configuración
    // completa no se manda nada y el pago sigue igual
    RESEND_API_KEY?: string;
    EMAIL_FROM?: string;
    // Dirección pública de la tienda para los enlaces del email: https, o http solo con localhost
    STORE_URL?: string;
    // Solo pruebas: Resend simulado en 127.0.0.1 (cualquier otro valor se ignora)
    RESEND_API_BASE?: string;
    // Cierre privado (etapa G, src/lib/private-store.ts): la clave es secreta (al menos 32 caracteres),
    // solo en los secretos de Wrangler. TIENDA_PUBLICA = 'si' abre la tienda al lanzar
    TIENDA_PRIVADA_CLAVE?: string;
    TIENDA_PUBLICA?: string;
  };
}
