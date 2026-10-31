import settings from '../data/settings.json';

// Con número cargado usa el mensaje precargado; sin número cae en el enlace general.
export function whatsappUrl(message?: string): string {
  const { number, generalUrl } = settings.whatsapp;
  if (!number) return generalUrl;
  return message ? `https://wa.me/${number}?text=${encodeURIComponent(message)}` : `https://wa.me/${number}`;
}
