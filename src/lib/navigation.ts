import type { SiteData } from './db';
import { hasCatalog } from './catalog';
import { CONTACT_MESSAGE, whatsappUrl } from './whatsapp';

export const navigationLinks = (site: SiteData) =>
  site.settings.navigation
    .filter((item: any) => hasCatalog(site) || !item.requiresCatalog)
    .map((item: any) => ({
      label: item.label,
      // Productos siempre lleva al catálogo. La configuración de producción todavía guarda el ancla
      // vieja del inicio (/#recursos), y el menú no se edita desde el panel
      href: item.href === 'whatsapp' ? whatsappUrl(CONTACT_MESSAGE) : item.requiresCatalog || /^\/?#recursos$/.test(item.href) ? '/productos' : item.href,
      external: item.href === 'whatsapp',
    }));
