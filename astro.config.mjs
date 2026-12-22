import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  output: 'server',
  adapter: cloudflare({ imageService: 'passthrough' }),
  session: false,
  devToolbar: { enabled: false },
  // Rechaza formularios enviados desde otro sitio (carrito y pedido). Es el valor por omisión de
  // Astro; queda escrito para que no se pierda en una actualización
  security: { checkOrigin: true },
  // Fecha fija para la promo (src/lib/promo.ts), solo en la tienda que compilan las pruebas
  // (admin/test/store-build.mjs). El build de producción corre con un entorno limpio sin esta variable:
  // queda vacía y la promo usa la hora real
  vite: { define: { __JF_PROMO_FECHA__: JSON.stringify(process.env.JF_PROMO_FECHA ?? '') } },
});
