import { buildMatch } from '../assign.js';
import { compareItems, FREE, push, type EngineContext, type Item } from '../context.js';
import { formatDay, formatQ } from '../format.js';
import { ADJ, baseScore, finalScore, makeParts } from '../score.js';
import { boundedSubsetSum } from '../subsetSum.js';
import type { EngineMatch, ScoreAdjustment } from '../types.js';

interface BatchCandidate {
  b: Item;
  day: number;
  members: Item[];
  excluded: Item[];
  expected: number;
  inferred: boolean;
  lag: number;
}

/**
 * P3b — lote diario POS (03 §2.4). VisaNet y la mayoría de adquirentes acreditan un abono por
 * lote/día que agrupa decenas o cientos de ventas: el subset-sum de 5 ítems nunca lo encontraría.
 * Por cada abono de un procesador que liquida en lote se prueba Σ neto(ventas del procesador y
 * día) en su ventana, con tolerancia de 1 centavo por venta. Si sobran ventas (Σ > abono) se busca
 * qué 1–2 ventas explican la diferencia: el lote queda sugerido y esas ventas siguen libres.
 */
export function p3bBatch(ctx: EngineContext): EngineMatch[] {
  const w = ctx.settings.weights;
  const perItem = ctx.settings.tolerance.perItemCents;
  const groups = new Map<string, Item[]>();
  for (const s of ctx.sales) {
    if (s.state !== FREE || s.channel !== 'card' || !s.processor || s.amountCents <= 0) continue;
    push(groups, `${s.processor}|${s.currency}|${s.day}`, s);
  }

  const candidates: BatchCandidate[] = [];
  const surplusChecks: { b: Item; d: number; all: Item[]; nets: number[]; total: number; inferred: boolean }[] = [];
  for (const b of ctx.bank) {
    if (b.state !== FREE || b.amountCents <= 0 || !b.processor) continue;
    const proc = ctx.processorOf(b.processor);
    if (!proc || proc.settlement.mode !== 'daily_batch') continue;
    const from = ctx.firstSaleDay(b.day, proc.settlement.daysMax);
    for (let d = from; d <= b.day; d++) {
      const all = (groups.get(`${proc.code}|${b.currency}|${d}`) ?? []).filter((s) => s.state === FREE);
      if (all.length === 0) continue;
      let inferred = false;
      const nets = all.map((s) => {
        const r = ctx.batchNet(s, proc);
        inferred ||= r.inferred;
        return r.net;
      });
      const total = nets.reduce((t, x) => t + x, 0);
      const tol = perItem * all.length;
      const lag = b.day - d;
      if (Math.abs(total - b.amountCents) <= tol) {
        candidates.push({ b, day: d, members: all, excluded: [], expected: total, inferred, lag });
        continue;
      }
      if (total > b.amountCents) surplusChecks.push({ b, d, all, nets, total, inferred });
    }
  }
  // Lote incompleto (sobran ventas): solo para abonos y días sin un lote exacto. ¿1 o 2 ventas
  // explican exactamente la diferencia? Solución única o nada; queda sugerido.
  const exactBanks = new Set(candidates.map((c) => c.b));
  const exactGroups = new Set(candidates.map((c) => `${c.b.processor}|${c.b.currency}|${c.day}`));
  for (const { b, d, all, nets, total, inferred } of surplusChecks) {
    if (exactBanks.has(b) || exactGroups.has(`${b.processor}|${b.currency}|${d}`)) continue;
    const order = nets.map((n, i) => ({ n, i })).sort((x, y) => y.n - x.n || x.i - y.i);
    const r = boundedSubsetSum(order.map((x) => x.n), total - b.amountCents, perItem * 2, {
      minItems: 1,
      maxItems: 2,
      nodeBudget: ctx.settings.subsetSum.nodeBudget,
      maxSolutions: 2,
    });
    ctx.stats.subsetNodes += r.nodes;
    if (r.solutions.length !== 1) continue;
    const drop = new Set((r.solutions[0] ?? []).map((k) => order[k]?.i ?? -1));
    const members = all.filter((_, i) => !drop.has(i));
    const excluded = all.filter((_, i) => drop.has(i));
    const expected = nets.filter((_, i) => !drop.has(i)).reduce((t, x) => t + x, 0);
    candidates.push({ b, day: d, members, excluded, expected, inferred, lag: b.day - d });
  }

  // Exactos primero; luego menor desfase; orden estable.
  candidates.sort(
    (x, y) => x.excluded.length - y.excluded.length || Math.abs(x.lag) - Math.abs(y.lag) || compareItems(x.b, y.b) || x.day - y.day,
  );
  const perBank = new Map<number, number>();
  const perGroup = new Map<string, number>();
  const gKey = (c: BatchCandidate) => `${c.b.processor}|${c.b.currency}|${c.day}`;
  for (const c of candidates) {
    perBank.set(c.b.idx, (perBank.get(c.b.idx) ?? 0) + 1);
    perGroup.set(gKey(c), (perGroup.get(gKey(c)) ?? 0) + 1);
  }

  const out: EngineMatch[] = [];
  for (const c of candidates) {
    if (c.b.state !== FREE || c.members.some((s) => s.state !== FREE)) continue;
    const proc = ctx.processorOf(c.b.processor);
    const first = c.members[0];
    if (!first || !proc) continue;
    const date = ctx.dateScore(c.b, first);
    const gross = c.members.reduce((t, s) => t + s.amountCents, 0);
    const parts = makeParts(w, {
      amount: [1, `Lote ${proc.code} del ${formatDay(c.day)}: ${c.members.length} ventas, bruto ${formatQ(gross)}, neto esperado ${formatQ(c.expected)}; banco ${formatQ(c.b.amountCents)}`],
      date: [date.s, date.detail],
      reference: [0.5, 'El abono del lote no trae referencias por venta'],
      commission: c.inferred
        ? [0.6, `${proc.code}: tarifa por defecto en ventas sin tipo de tarjeta (comisión total ${formatQ(gross - c.expected)})`]
        : [1, `${proc.code}: comisión + IVA de ${c.members.length} ventas = ${formatQ(gross - c.expected)}`],
    });
    const adjustments: ScoreAdjustment[] = [];
    const unique = (perBank.get(c.b.idx) ?? 0) === 1 && (perGroup.get(gKey(c)) ?? 0) === 1;
    if (unique) adjustments.push(ADJ.unique);
    if (c.excluded.length > 0) {
      adjustments.push({ points: -10, reason: `Se excluyeron ${c.excluded.length} ventas para cuadrar el lote` });
    }
    const score = finalScore(baseScore(parts), adjustments);
    const status = c.excluded.length === 0 && unique && score >= ctx.settings.thresholds.auto ? 'auto' : 'suggested';
    out.push(buildMatch(ctx, { pass: 'P3b', bank: [c.b], sales: c.members, status, score, parts, adjustments, expected: c.expected }));
  }
  return out;
}
