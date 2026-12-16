import type { EngineSettings } from './settings.js';
import type { Breakdown, ScoreAdjustment, ScoreComponent } from './types.js';

/**
 * Score 0–100 (03 §3.1): round(45·sMonto + 20·sFecha + 25·sRef + 10·sComisión + ajustes).
 * Sin monto correcto (sMonto = 0) el máximo es 55: ninguna combinación de fecha y referencia
 * puede auto-conciliar un monto distinto.
 */

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r1 = (x: number) => Math.round(x * 10) / 10;

export function component(weight: number, s: number, detail: string): ScoreComponent {
  const v = Math.min(1, Math.max(0, s));
  return { weight, s: r3(v), points: r1(weight * v), detail };
}

/**
 * sMonto: 1 si el residuo ≤ 1 centavo × componentes redondeados; lineal hasta 0 en `tol`;
 * 0 fuera de tolerancia.
 */
export function amountS(residual: number, units: number, tol: number): number {
  const r = Math.abs(residual);
  if (r <= units) return 1;
  if (r > tol || tol <= units) return 0;
  return 1 - (r - units) / (tol - units);
}

export interface Parts {
  amount: ScoreComponent;
  date: ScoreComponent;
  reference: ScoreComponent;
  commission: ScoreComponent;
}

/** Suma sin ajustes ni redondeo (para ordenar aristas). */
export function baseScore(p: Parts): number {
  return p.amount.weight * p.amount.s + p.date.weight * p.date.s + p.reference.weight * p.reference.s + p.commission.weight * p.commission.s;
}

export function finalScore(base: number, adjustments: readonly ScoreAdjustment[]): number {
  const total = base + adjustments.reduce((t, a) => t + a.points, 0);
  return Math.max(0, Math.min(100, Math.round(total)));
}

export function breakdown(p: Parts, adjustments: ScoreAdjustment[]): Breakdown {
  return { amount: p.amount, date: p.date, reference: p.reference, commission: p.commission, adjustments };
}

export function makeParts(
  w: EngineSettings['weights'],
  v: { amount: [number, string]; date: [number, string]; reference: [number, string]; commission: [number, string] },
): Parts {
  return {
    amount: component(w.amount, ...v.amount),
    date: component(w.date, ...v.date),
    reference: component(w.reference, ...v.reference),
    commission: component(w.commission, ...v.commission),
  };
}

export const ADJ = {
  unique: { points: 5, reason: 'Único candidato de ambos lados en la ventana' },
  ambiguous: { points: -10, reason: 'Hay otra opción a 3 puntos o menos' },
  extraItems: (n: number): ScoreAdjustment => ({ points: -2 * n, reason: `${n} ítems por encima de 2 en el grupo` }),
} as const;
