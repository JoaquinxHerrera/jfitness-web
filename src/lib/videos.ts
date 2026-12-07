// Videos de YouTube de la tienda. La página muestra una miniatura local y solo carga el reproductor
// cuando se toca play: hasta entonces no hay ninguna conexión con YouTube. El video empieza desde el
// principio (sin inicio forzado)
export interface YouTubeVideo {
  id: string;
  title: string;
  thumbnail: string;
}

// Inicio: el final de la definición (Road to Prime, último capítulo). Fuente: https://youtu.be/cfRXalMoSD0
export const HOME_VIDEO: YouTubeVideo = {
  id: 'cfRXalMoSD0',
  title: 'FIN del ROAD to PRIME | ULTIMO capitulo',
  thumbnail: '/img/jf-video-definicion.webp',
};

// Sin JavaScript, el enlace abre el video en YouTube
export const videoWatchUrl = (video: YouTubeVideo) => `https://youtu.be/${video.id}`;
export const videoEmbedUrl = (video: YouTubeVideo) => `https://www.youtube-nocookie.com/embed/${video.id}?autoplay=1&rel=0&playsinline=1`;
