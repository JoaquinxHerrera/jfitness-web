import settings from '../data/settings.json';
import { hasCatalog } from './catalog';
import { whatsappUrl } from './whatsapp';

export const navigationLinks = settings.navigation
  .filter((item) => hasCatalog || !item.requiresCatalog)
  .map((item) => ({
    label: item.label,
    href: item.href === 'whatsapp' ? whatsappUrl() : item.href,
    external: item.href === 'whatsapp',
  }));
