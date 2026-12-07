import { SELLER } from './seller';

// Todos los botones de WhatsApp de la tienda: formato oficial wa.me con el número del titular, con el
// mensaje precargado cuando lo hay. No depende de la configuración de la base: el enlace general que
// guardaba (api.whatsapp.com/message/…) dejó de abrir el chat
export const whatsappUrl = (message?: string) =>
  message ? `${SELLER.whatsappUrl}?text=${encodeURIComponent(message)}` : SELLER.whatsappUrl;
