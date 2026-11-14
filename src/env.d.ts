/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    site: import('./lib/db').SiteData;
  }
}

declare module 'cloudflare:workers' {
  export const env: {
    DB: D1Database;
    FILES: R2Bucket;
    MEDIA: R2Bucket;
    // Mercado Pago (paso 11). El token es secreto: va en .dev.vars, nunca en el código
    MP_ACCESS_TOKEN?: string;
    PUBLIC_SITE_URL?: string;
    // Solo pruebas: API simulada en 127.0.0.1 (cualquier otro valor se ignora)
    MP_API_BASE?: string;
  };
}
