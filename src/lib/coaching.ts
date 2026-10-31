import coaching from '../data/coaching-plans.json';

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

const joinList = (items: string[]) => `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`;

// Resumen para preguntas frecuentes: sale de los mismos datos que las tarjetas de planes.
export const plansSummary = () => {
  const plans = coaching.plans.map((plan) => `${plan.name}: ${joinList(plan.includes.map(lowerFirst))}.`);
  return `Depende del plan que elijas. ${plans.join(' ')}`;
};
