import { assignGreedy, capEdges, decisionToMatch, type Edge } from '../assign.js';
import { FREE, lowerBound, type EngineContext, type Item } from '../context.js';
import { formatQ } from '../format.js';
import { amountS, baseScore, makeParts } from '../score.js';
import type { EngineMatch } from '../types.js';

/** Tope de candidatos por ítem (03 §2.5). */
export const MAX_EDGES_PER_ITEM = 20;
/** Comisión: 1 centavo por componente redondeado (comisión, IVA, retención). */
const COMMISSION_UNITS = 3;

/** Días de venta a recorrer para un abono: [primer día dentro de lagMax, banco − lagMin]. */
function saleDays(ctx: EngineContext, b: Item, maxBiz: number): number[] {
  const from = ctx.firstSaleDay(b.day, maxBiz);
  const to = b.day - ctx.settings.window.lagMin;
  const out: number[] = [];
  for (let d = from; d <= to; d++) out.push(d);
  return out;
}

/**
 * P1 (exacta) y P2 (tolerancia), 03 §2.4. Mismo signo, moneda y canal compatibles, ventana de
 * fechas por canal. P1 = monto idéntico y (número compartido o desfase de 0–1 día hábil).
 * P2 = |banco − venta| ≤ min(max(Q1, 0.2 %), Q25); con monto no exacto la referencia debe
 * confirmar (número, alias o texto ≥ `fuzzy.affinity`). Los depósitos de efectivo solo entran aquí
 * con un número compartido: un monto igual a una sola venta no prueba nada cuando el depósito
 * suele agrupar varias (van a P5, cortes de caja).
 */
export function exactAndToleranceEdges(ctx: EngineContext, only: 'exact' | 'tolerance' | 'all' = 'all'): Edge[] {
  const w = ctx.settings.weights;
  const t = ctx.settings.tolerance;
  const edges: Edge[] = [];
  for (const b of ctx.bank) {
    if (b.state !== FREE) continue;
    const abs = Math.abs(b.amountCents);
    // Cota de tolerancia para el rango de búsqueda (la exacta depende de cada venta).
    const tolHi = Math.min(t.capCents, Math.max(t.absCents, Math.ceil((abs * t.pct) / (1 - t.pct)) + 1));
    for (const d of saleDays(ctx, b, ctx.maxLagForBank(b))) {
      const list = ctx.salesByDay.get(d);
      if (!list) continue;
      for (let i = lowerBound(list, b.amountCents - tolHi); i < list.length; i++) {
        const s = list[i];
        if (!s || s.amountCents > b.amountCents + tolHi) break;
        if (s.state !== FREE || !ctx.compatible(b, s)) continue;
        const residual = b.amountCents - s.amountCents;
        const tol = ctx.tolFor(Math.abs(s.amountCents));
        if (Math.abs(residual) > tol) continue;
        const date = ctx.dateScore(b, s);
        if (!date.inWindow) continue;
        const ref = ctx.refScore(b, s);
        const shared = ref.strong && ref.s === 1;
        if (b.channel === 'cash' && !shared) continue;
        if (ctx.contradicts(b, s, ref)) continue;
        if (!ref.strong && (ctx.anchoredElsewhere(s, b) || ctx.anchoredElsewhere(b, s))) continue;
        const exact = residual === 0;
        if (only === 'exact' ? !exact : only === 'tolerance' && exact) continue;
        // Monto distinto + referencia que no confirma = dos debilidades: no se propone.
        if (!exact && !ctx.confirms(b, s, ref)) continue;
        const pass = exact && (shared || (date.bizLag >= 0 && date.bizLag <= 1)) ? 'P1' : 'P2';
        const sM = amountS(residual, exact ? 0 : t.perItemCents, tol);
        const amountDetail = exact
          ? `Monto idéntico ${formatQ(s.amountCents)}`
          : `Banco ${formatQ(b.amountCents)} vs venta ${formatQ(s.amountCents)} (diferencia ${formatQ(residual)}, tolerancia ${formatQ(tol)})`;
        const parts = makeParts(w, {
          amount: [sM, amountDetail],
          date: [date.s, date.detail],
          reference: [ref.s, ref.detail],
          commission: [1, 'Sin comisión que descontar'],
        });
        edges.push({ b, s, pass, parts, base: baseScore(parts), expected: s.amountCents, residual, lag: date.lag, strong: ref.strong });
      }
    }
  }
  return edges;
}

/**
 * P3a — comisión por transacción (03 §2.4, §6): ventas con tarjeta de procesadores que liquidan
 * por transacción (o desconocidos). |banco − neto esperado| ≤ 3 centavos. Sin tipo de tarjeta o
 * sin procesador se prueban todas las tarifas y gana la de menor residuo (sComisión 0.6). Si el
 * procesador no tiene tarifas configuradas, la tasa implícita dentro del rango global da un
 * candidato con sComisión 0.3 que nunca es automático.
 */
export function commissionEdges(ctx: EngineContext): Edge[] {
  const w = ctx.settings.weights;
  const units = ctx.settings.tolerance.perItemCents * COMMISSION_UNITS;
  const range = ctx.settings.commissions.feeInferenceRange;
  const maxRate = ctx.maxEffectiveRate();
  const maxFixed = ctx.maxFixedCents();
  const edges: Edge[] = [];
  for (const b of ctx.bank) {
    if (b.state !== FREE || b.amountCents <= 0) continue;
    if (b.channel !== 'card' && b.channel !== 'unknown') continue;
    const bankProc = ctx.processorOf(b.processor);
    if (bankProc && bankProc.settlement.mode === 'daily_batch') continue;
    const grossMax = Math.ceil(b.amountCents / (1 - maxRate)) + maxFixed + units;
    for (const d of saleDays(ctx, b, ctx.maxLagForBank(b))) {
      const list = ctx.salesByDay.get(d);
      if (!list) continue;
      for (let i = lowerBound(list, b.amountCents + 1); i < list.length; i++) {
        const s = list[i];
        if (!s || s.amountCents > grossMax) break;
        if (s.state !== FREE || s.channel !== 'card' || !ctx.compatible(b, s)) continue;
        const proc = ctx.processorOf(s.processor ?? b.processor);
        if (proc && proc.settlement.mode === 'daily_batch') continue;
        const date = ctx.dateScore(b, s);
        if (!date.inWindow) continue;

        let best: { net: number; inferred: boolean; detail: string } | null = null;
        for (const o of ctx.netOptions(s, b.processor)) {
          if (!best || Math.abs(b.amountCents - o.net) < Math.abs(b.amountCents - best.net)) best = o;
        }
        let commission: [number, string];
        let expected: number;
        let noAuto = false;
        if (best && Math.abs(b.amountCents - best.net) <= units && best.net !== s.amountCents) {
          expected = best.net;
          commission = best.inferred
            ? [0.6, `Tarifa inferida (no venía el tipo de tarjeta o el procesador): ${best.detail}`]
            : [1, best.detail];
        } else if (!ctx.feesConfigured(proc)) {
          const implied = 1 - b.amountCents / s.amountCents;
          if (implied < range.minPct || implied > range.maxPct) continue;
          expected = b.amountCents;
          noAuto = true;
          commission = [0.3, `Tasa implícita ${(implied * 100).toFixed(2)} %: configure la comisión de ${proc?.code ?? 'este procesador'}`];
        } else continue;

        const residual = b.amountCents - expected;
        const ref = ctx.refScore(b, s);
        if (ctx.contradicts(b, s, ref)) continue;
        if (!ref.strong && (ctx.anchoredElsewhere(s, b) || ctx.anchoredElsewhere(b, s))) continue;
        const parts = makeParts(w, {
          amount: [amountS(residual, units, units), `Neto esperado ${formatQ(expected)} de una venta de ${formatQ(s.amountCents)}; banco ${formatQ(b.amountCents)}`],
          date: [date.s, date.detail],
          reference: [ref.s, ref.detail],
          commission,
        });
        edges.push({ b, s, pass: 'P3a', parts, base: baseScore(parts), expected, residual, lag: date.lag, strong: ref.strong, noAuto });
      }
    }
  }
  return edges;
}

/**
 * Etapa 1:1 (P1 + P2 + P3a). Las aristas de las tres reglas se asignan juntas para que la
 * comprobación de ambigüedad vea a todos los candidatos 1:1 de un ítem (una exacta de 0 días sin
 * referencia no debe ganarle en silencio a la verdadera de 2 días con referencia).
 */
export function oneToOneStage(ctx: EngineContext): EngineMatch[] {
  const edges = capEdges([...exactAndToleranceEdges(ctx, 'exact'), ...commissionEdges(ctx)], MAX_EDGES_PER_ITEM);
  return assignGreedy(ctx, edges, { allowAuto: true }).map((d) => decisionToMatch(ctx, d));
}

/**
 * P2 con monto distinto (tolerancia), diferido hasta después de P5: un abono parcial de un N:1 o
 * una venta de un 1:N suele estar a pocos centavos de otra venta del mismo cliente; lo exacto
 * (incluidas las sumas) tiene prioridad sobre lo aproximado.
 */
export function toleranceStage(ctx: EngineContext): EngineMatch[] {
  const edges = capEdges(exactAndToleranceEdges(ctx, 'tolerance'), MAX_EDGES_PER_ITEM);
  return assignGreedy(ctx, edges, { allowAuto: true }).map((d) => decisionToMatch(ctx, d));
}
