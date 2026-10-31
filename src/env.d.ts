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
  };
}
