import { buildMatch } from '../assign.js';
import { lastDayWithin } from '../calendar.js';
import { cashRuns } from './p5CashRuns.js';
import { compareItems, FREE, matchKey, push, type EngineContext, type Item } from '../context.js';
import { formatQ } from '../format.js';
import { ADJ, baseScore, finalScore, makeParts } from '../score.js';
import type { EngineMatch, ScoreAdjustment } from '../types.js';

/**
 * P5 — 1:N y N:1 sobre lo que queda (03 §5). Dos estrategias:
 *
 * 1. Cortes de caja (efectivo, `p5CashRuns.ts`): tramos de ventas consecutivas del mismo día.
 * 2. Subset-sum acotado con afinidad: objetivos (abono → ventas, o venta → abonos) cuyos miembros
 *    tienen afinidad de referencia (número, alias o texto ≥ `fuzzy.affinity`) o no traen
 *    referencia; al menos uno con afinidad fuerte. Solo monto, sin afinidad, nunca alcanza.
 *
 * Una solución única puede ser automática; dos o más → sugerida con `alternatives` (03 §5.3).
 */
export function p5Subset(ctx: EngineContext, deadline: number): EngineMatch[] {
  const out: EngineMatch[] = [];
  out.push(...cashRuns(ctx));
  out.push(...affinitySubsets(ctx, 'bank', deadline));
  out.push(...affinitySubsets(ctx, 'sales', deadline));
  return out;
}

// ── 2. Subset-sum con afinidad ─────────────────────────────────────────────

interface Cand {
  item: Item;
  ref: number;
  strong: boolean;
  lag: number;
  refDetail: string;
}

/**
 * `target = 'bank'`: 1:N (un abono = varias ventas). `target = 'sales'`: N:1 (una venta pagada en
 * varios abonos). Efectivo queda fuera (lo resuelven los cortes de caja).
 */
function affinitySubsets(ctx: EngineContext, target: 'bank' | 'sales', deadline: number): EngineMatch[] {
  const ss = ctx.settings.subsetSum;
  const perItem = ctx.settings.tolerance.perItemCents;
  const others = target === 'bank' ? ctx.sales : ctx.bank;
  const othersByDay = new Map<number, Item[]>();
  for (const o of others) if (o.state === FREE && o.channel !== 'cash') push(othersByDay, o.day, o);

  interface Target {
    t: Item;
    cands: Cand[];
  }
  const targets: Target[] = [];
  for (const t of target === 'bank' ? ctx.bank : ctx.sales) {
    if (t.state !== FREE || t.channel === 'cash' || t.amountCents === 0) continue;
    // Banco: ventas de [b − daysBefore hábiles, b + daysAfter]. Venta: abonos del rango simétrico.
    const from = target === 'bank' ? ctx.firstSaleDay(t.day, ss.daysBefore) : t.day - ss.daysAfter;
    const to = target === 'bank' ? t.day + ss.daysAfter : lastDayWithin(t.day, ss.daysBefore, ctx.holidays);
    const cands: Cand[] = [];
    for (let d = from; d <= to; d++) {
      for (const o of othersByDay.get(d) ?? []) {
        if (o.state !== FREE) continue;
        const [b, s] = target === 'bank' ? [t, o] : [o, t];
        if (!ctx.compatible(b, s) || Math.abs(o.amountCents) >= Math.abs(t.amountCents)) continue;
        const ref = ctx.refScore(b, s);
        // Fuerte: la referencia confirma (número, alias o nombre con ≥ 2 tokens). Débil: sin texto
        // útil o un fragmento compatible. Los que contradicen no entran.
        if (ctx.contradicts(b, s, ref)) continue;
        if (!ref.strong && (ctx.anchoredElsewhere(o, t) || ctx.anchoredElsewhere(t, o))) continue;
        const strong = ctx.confirms(b, s, ref);
        cands.push({ item: o, ref: ref.s, strong, lag: b.day - s.day, refDetail: ref.detail });
      }
    }
    if (cands.length >= 2 && cands.some((c) => c.strong)) targets.push({ t, cands });
  }
  // Primero los objetivos con menos candidatos; a igualdad, mayor monto (03 §5.2).
  targets.sort(
    (x, y) => x.cands.length - y.cands.length || Math.abs(y.t.amountCents) - Math.abs(x.t.amountCents) || compareItems(x.t, y.t),
  );

  const out: EngineMatch[] = [];
  for (const { t, cands } of targets) {
    if (t.state !== FREE) continue;
    if (ctx.stats.subsetNodes >= ss.globalNodeBudget || Date.now() > deadline) {
      ctx.stats.subsetBudgetExhausted++;
      continue;
    }
    // Tarjeta: 1 centavo de redondeo por ítem. Transferencias: sumas exactas (no hay redondeo).
    const tol = t.channel === 'card' ? perItem * ss.maxItems : 0;
    const res = strongPlusOne(cands, Math.abs(t.amountCents), tol, ss.maxItems, ss.maxCandidates, ss.nodeBudget);
    ctx.stats.subsetNodes += res.nodes;
    const sols = res.solutions.filter((sol) => {
      const ids = sol.map((c) => c.item.id);
      return !ctx.rejected.has(target === 'bank' ? matchKey([t.id], ids) : matchKey(ids, [t.id]));
    });
    const best = sols[0];
    if (!best) continue;
    out.push(groupMatch(ctx, t, best, target, sols.length === 1 && !res.exhausted, sols.length - 1));
  }
  return out;
}

/**
 * Subset-sum acotado (03 §5.1) con la regla de afinidad: miembros fuertes (la referencia
 * confirma) y COMO MUCHO uno débil (sin texto útil): con varios débiles casi cualquier monto se
 * arma por casualidad. DFS con poda sobre los fuertes (ordenados de mayor a menor, máx. K) y, en
 * cada nodo, búsqueda por hash del débil que completa la suma. Presupuesto de nodos determinista;
 * se detiene en la segunda solución.
 */
function strongPlusOne(
  cands: readonly Cand[],
  target: number,
  tol: number,
  maxItems: number,
  maxCandidates: number,
  nodeBudget: number,
): { solutions: Cand[][]; nodes: number; exhausted: boolean } {
  const live = cands.filter((c) => c.item.state === FREE);
  const strong = live
    .filter((c) => c.strong)
    .sort((x, y) => y.ref - x.ref || Math.abs(x.lag) - Math.abs(y.lag) || compareItems(x.item, y.item))
    .slice(0, maxCandidates)
    .sort((x, y) => Math.abs(y.item.amountCents) - Math.abs(x.item.amountCents) || compareItems(x.item, y.item));
  const weakByAmount = new Map<number, Cand[]>();
  for (const c of live) if (!c.strong) push(weakByAmount, Math.abs(c.item.amountCents), c);
  for (const list of weakByAmount.values()) list.sort((x, y) => Math.abs(x.lag) - Math.abs(y.lag) || compareItems(x.item, y.item));
  const out = { solutions: [] as Cand[][], nodes: 0, exhausted: false };
  const chosen: Cand[] = [];
  const MAX_SOLUTIONS = 2;
  const record = (sol: Cand[]) => {
    out.solutions.push(sol);
    return out.solutions.length >= MAX_SOLUTIONS;
  };
  const dfs = (start: number, sum: number): boolean => {
    if (++out.nodes > nodeBudget) {
      out.exhausted = true;
      return true;
    }
    if (chosen.length >= 1) {
      const rest = target - sum;
      if (Math.abs(rest) <= tol && chosen.length >= 2 && record([...chosen])) return true;
      if (rest > tol && chosen.length < maxItems) {
        for (let v = rest - tol; v <= rest + tol; v++) {
          for (const w of weakByAmount.get(v) ?? []) if (record([...chosen, w])) return true;
        }
      }
    }
    if (chosen.length >= maxItems) return false;
    for (let j = start; j < strong.length; j++) {
      const c = strong[j];
      if (!c) continue;
      const v = Math.abs(c.item.amountCents);
      if (sum + v > target + tol) continue;
      chosen.push(c);
      const stop = dfs(j + 1, sum + v);
      chosen.pop();
      if (stop) return true;
    }
    return false;
  };
  dfs(0, 0);
  return out;
}

function groupMatch(ctx: EngineContext, t: Item, sol: Cand[], target: 'bank' | 'sales', unique: boolean, alternatives: number): EngineMatch {
  const w = ctx.settings.weights;
  const members = sol.map((c) => c.item);
  const bank = target === 'bank' ? [t] : members;
  const sales = target === 'bank' ? members : [t];
  const total = members.reduce((x, m) => x + m.amountCents, 0);
  // sFecha = el peor desfase del grupo; sRef = promedio de los miembros (03 §3.1).
  let worst = { s: 1, detail: '' };
  for (const b of bank) {
    for (const s of sales) {
      const d = ctx.dateScore(b, s, ctx.settings.subsetSum.daysBefore);
      if (d.s <= worst.s) worst = d;
    }
  }
  const refAvg = sol.reduce((x, c) => x + c.ref, 0) / sol.length;
  const label = target === 'bank' ? `${members.length} ventas` : `${members.length} abonos`;
  const parts = makeParts(w, {
    amount: [1, `${target === 'bank' ? 'Abono' : 'Venta'} ${formatQ(t.amountCents)} = ${label} (${formatQ(total)})`],
    date: [worst.s, worst.detail],
    reference: [refAvg, `Promedio de ${sol.length} referencias (${Math.round(refAvg * 100)} %)`],
    commission: [1, 'Sin comisión que descontar'],
  });
  const adjustments: ScoreAdjustment[] = [];
  if (unique) adjustments.push(ADJ.unique);
  else adjustments.push({ points: -10, reason: `Hay ${alternatives || 1} combinación más que suma lo mismo` });
  if (members.length > 2) adjustments.push(ADJ.extraItems(members.length - 2));
  const score = finalScore(baseScore(parts), adjustments);
  const status = unique && score >= ctx.settings.thresholds.auto ? 'auto' : 'suggested';
  const expected = sales.reduce((x, s) => x + s.amountCents, 0);
  return buildMatch(ctx, { pass: 'P5', bank, sales, status, score, parts, adjustments, expected, alternatives });
}
