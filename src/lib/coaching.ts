const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

const joinList = (items: string[]) => `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`;

// Resumen para preguntas frecuentes: sale de los mismos datos que las tarjetas de planes.
export const plansSummary = (coaching: any) => {
  const plans = coaching.plans.map((plan: any) => `${plan.name}: ${joinList(plan.includes.map(lowerFirst))}.`);
  return `Depende del plan que elijas. ${plans.join(' ')}`;
};

// Beneficios que se suman desde el código a la lista de un plan, después de los que vienen de la
// base. Se muestran en la tarjeta de ese plan (Inicio y Asesorías); el resumen de preguntas
// frecuentes no los usa.
export interface PlanExtra { title: string; text: string; }
export const PLAN_EXTRAS: Record<string, PlanExtra[]> = {
  'Plan Premium': [{
    title: 'Posibilidad de entrenar presencialmente conmigo',
    text: 'Si coordinamos y hay disponibilidad, vas a poder entrenar conmigo presencialmente para trabajar juntos tu técnica y ejecución de ejercicios.',
  }],
};
