// Inicio: textos y datos de la landing que viven en el código (no en la base). Cambiarlos acá los
// cambia en la página y en sus datos para buscadores.

// Frase de temporada arriba del título del Hero. Para sacarla al terminar la temporada, dejarla en ''
export const HERO_TAGLINE = 'Llegá al verano en tu prime';

// Título y descripción de búsqueda del inicio (también Open Graph y Twitter). {desde} se reemplaza
// por el precio mensual más bajo de los planes, para que no quede desactualizado
export const HOME_TITLE = 'Jota Fitness | Asesoría online de entrenamiento y alimentación';
export const HOME_DESCRIPTION =
  'Asesoría online con plan de comidas y rutina personalizados y seguimiento semanal por WhatsApp. Bajá grasa o ganá músculo. Desde {desde} por mes.';

// Portada del Hero: texto alternativo y versiones livianas de la imagen de escritorio (la de la base
// queda como respaldo para navegadores sin AVIF ni WebP)
export const HERO_IMAGE_ALT = 'Jota, coach de JotaFitness, haciendo doble bíceps en el gimnasio';
export const HERO_IMAGE_FORMATS: Record<string, { type: string; src: string }[]> = {
  '/img/jf-portada-escritorio.jpg': [
    { type: 'image/avif', src: '/img/jf-portada-escritorio.avif' },
    { type: 'image/webp', src: '/img/jf-portada-escritorio.webp' },
  ],
};

// Sección "¿Para quién es la asesoría?", entre el Hero y los planes
export const FOR_WHOM = {
  title: { text: '¿Para quién es', highlight: 'la asesoría?' },
  items: [
    'Entrenás pero no ves los cambios que esperás',
    'Te cuesta sostener la dieta, sobre todo los findes',
    'No sabés cuánto ni qué comer para tu objetivo',
    'Querés bajar grasa o ganar músculo sin dietas extremas',
    'Necesitás a alguien que te ajuste el plan y te haga seguimiento',
  ],
  button: { label: 'Ver planes', href: '#planes' },
};
