// Testimonios del inicio (entre los planes y "Cómo funciona"). Mientras la lista esté vacía, la
// sección no se muestra. Para sumar uno, agregar un objeto a TESTIMONIALS; la foto o captura es
// opcional y va en public/img/testimonios/ (por ejemplo '/img/testimonios/nombre.webp').
//
// Ejemplo:
// {
//   name: 'Nombre',
//   goal: 'Bajar grasa',
//   result: '-8 kg en 4 meses',
//   text: 'Texto corto del testimonio.',
//   image: '/img/testimonios/nombre.webp',
//   imageAlt: 'Antes y después de Nombre',
// },

export interface Testimonial {
  name: string;
  goal: string;
  result: string;
  text: string;
  image?: string;
  imageAlt?: string;
}

export const TESTIMONIALS: Testimonial[] = [];
