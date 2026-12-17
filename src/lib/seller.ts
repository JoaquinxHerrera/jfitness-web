// Datos del titular de la tienda: una sola fuente para las páginas legales, el pie, el botón de
// arrepentimiento y su email. Cambiarlos acá los cambia en todos lados.
export const SELLER = {
  name: 'Joaquín Darío Herrera',
  brand: 'JFitness',
  cuit: '20-41559125-0',
  taxStatus: 'Persona humana, monotributista categoría C',
  address: 'Suipacha 1331, Ingeniero Maschwitz (CP 1623), provincia de Buenos Aires, Argentina',
  email: 'contacto@jotafitness.com.ar',
  whatsapp: '+54 9 11 6114-3857',
  whatsappUrl: 'https://wa.me/5491161143857',
  hours: 'lunes a viernes de 9:00 a 17:00 (hora argentina)',
  supportManager: 'Joaquín Darío Herrera',
  site: 'jotafitness.com.ar',
} as const;

// Perfiles en redes: el pie, la sección del inicio y los datos estructurados salen de acá
export const SOCIAL = [
  { network: 'Instagram', icon: 'instagram', url: 'https://www.instagram.com/jotafitness1/', handle: '@jotafitness1' },
  { network: 'TikTok', icon: 'tiktok', url: 'https://www.tiktok.com/@jotafitness1', handle: '@jotafitness1' },
  { network: 'YouTube', icon: 'youtube', url: 'https://www.youtube.com/@jotafitness1', handle: '@jotafitness1' },
] as const;

// Fecha de la versión vigente de los textos legales (se muestra en cada página legal)
export const LEGAL_VERSION = '16 de diciembre de 2026';

// Plazo comprometido para resolver una solicitud de arrepentimiento e iniciar el reintegro que corresponda
export const WITHDRAWAL_RESOLUTION_BUSINESS_DAYS = 5;
// Plazo legal para arrepentirse (art. 34, Ley 24.240; art. 1110, Código Civil y Comercial)
export const WITHDRAWAL_TERM_DAYS = 10;
