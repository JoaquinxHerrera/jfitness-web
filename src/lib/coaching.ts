const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

const joinList = (items: string[]) => `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`;

// Resumen para preguntas frecuentes: sale de los mismos datos que las tarjetas de planes.
export const plansSummary = (coaching: any) => {
  const plans = coaching.plans.map((plan: any) => `${plan.name}: ${joinList(plan.includes.map(lowerFirst))}.`);
  return `Depende del plan que elijas. ${plans.join(' ')}`;
};

// Preguntas frecuentes con su respuesta final: la sección y sus datos estructurados (FAQPage) salen
// de acá, para que digan siempre lo mismo
export const faqItems = (home: any, coaching: any) =>
  home.faq.items.map((item: any) => ({
    question: item.question as string,
    answer: (item.source === 'plans' ? plansSummary(coaching) : item.answer) as string,
    open: Boolean(item.open),
  }));

// Beneficios que se suman desde el código a la lista de un plan, después de los que vienen de la
// base. Se muestran en la tarjeta de ese plan (Inicio y Asesorías); el resumen de preguntas
// frecuentes no los usa.
export const PLAN_EXTRAS: Record<string, string[]> = {
  'Plan Premium': ['Opción de coordinar un entrenamiento presencial juntos (sujeto a disponibilidad)'],
};
