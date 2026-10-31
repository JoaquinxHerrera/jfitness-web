// Con número cargado usa el mensaje precargado; sin número cae en el enlace general.
export function whatsappUrl(settings: any, message?: string): string {
  const { number, generalUrl } = settings.whatsapp;
  if (!number) return generalUrl;
  return message ? `https://wa.me/${number}?text=${encodeURIComponent(message)}` : `https://wa.me/${number}`;
}
