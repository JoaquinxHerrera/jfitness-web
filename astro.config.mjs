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
});
