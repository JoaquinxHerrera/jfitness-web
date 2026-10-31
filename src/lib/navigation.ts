import type { SiteData } from './db';
import { hasCatalog } from './catalog';
import { whatsappUrl } from './whatsapp';

export const navigationLinks = (site: SiteData) =>
  site.settings.navigation
    .filter((item: any) => hasCatalog(site) || !item.requiresCatalog)
    .map((item: any) => ({
      label: item.label,
      href: item.href === 'whatsapp' ? whatsappUrl(site.settings) : item.href,
      external: item.href === 'whatsapp',
    }));
