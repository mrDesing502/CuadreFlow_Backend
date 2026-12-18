import { compareItems, matchKey, MATCHED, FREE, type EngineContext, type Item } from './context.js';
import { ADJ, breakdown, finalScore, type Parts } from './score.js';
import type { EngineMatch, MatchStatus, PassId, ScoreAdjustment } from './types.js';

/** Arista candidata 1:1 (03 §2.4). */
export interface Edge {
  b: Item;
  s: Item;
  pass: PassId;
  parts: Parts;
  /** Score sin ajustes (para ordenar). */
  base: number;
  expected: number;
  residual: number;
  lag: number;
  /** Número compartido o alias. */
  strong: boolean;
  /** Nunca automático (p. ej. tasa de comisión inferida). */
  noAuto?: boolean;
}

/** Orden total y determinista (03 §2.5): score desc, |Δmonto| asc, |lag| asc, banco, venta. */
export function compareEdges(x: Edge, y: Edge): number {
  return (
    y.base - x.base ||
    Math.abs(x.residual) - Math.abs(y.residual) ||
    Math.abs(x.lag) - Math.abs(y.lag) ||
    compareItems(x.b, y.b) ||
    compareItems(x.s, y.s)
  );
}

/** Tope de candidatos por ítem (los de mejor score). Devuelve las aristas ordenadas. */
export function capEdges(edges: Edge[], maxPerItem: number): Edge[] {
  edges.sort(compareEdges);
  const perBank = new Map<number, number>();
  const perSale = new Map<number, number>();
  const out: Edge[] = [];
  for (const e of edges) {
    const nb = perBank.get(e.b.idx) ?? 0;
    const ns = perSale.get(e.s.idx) ?? 0;
    if (nb >= maxPerItem || ns >= maxPerItem) continue;
    perBank.set(e.b.idx, nb + 1);
    perSale.set(e.s.idx, ns + 1);
    out.push(e);
  }
  return out;
}

/** Mismo monto, día, canal y procesador: para el cuadre da igual cuál se empareje con cuál. */
const equivalent = (a: Item, b: Item) =>
  a.amountCents === b.amountCents && a.day === b.day && a.channel === b.channel && a.processor === b.processor;

export interface Decision {
  edge: Edge;
  status: MatchStatus;
  score: number;
  adjustments: ScoreAdjustment[];
  interchangeable: boolean;
}

/**
 * Greedy por score con elección mutua (03 §2.5). Se recorren las aristas de mayor a menor; una
 * arista se acepta si sus dos extremos siguen libres. Es automática solo si además es la mejor
 * opción de ambos extremos y no hay otra arista "viva" (extremo libre) a ≤ gap puntos; si la hay,
 * queda sugerida con −10. Las alternativas equivalentes (mismo monto/día/canal) no son ambigüedad:
 * se emparejan en orden estable con `interchangeable = true` (03 §2.4).
 */
export function assignGreedy(
  ctx: EngineContext,
  sorted: readonly Edge[],
  opts: { allowAuto: boolean; minScore?: number },
): Decision[] {
  const th = ctx.settings.thresholds;
  const minScore = opts.minScore ?? th.suggested;
  const byBank = new Map<number, Edge[]>();
  const bySale = new Map<number, Edge[]>();
  for (const e of sorted) {
    (byBank.get(e.b.idx) ?? byBank.set(e.b.idx, []).get(e.b.idx))?.push(e);
    (bySale.get(e.s.idx) ?? bySale.set(e.s.idx, []).get(e.s.idx))?.push(e);
  }
  const out: Decision[] = [];
  // Ítems equivalentes a otro ya emparejado de forma arbitraria: su pareja también es intercambiable.
  const swappable = new Set<Item>();
  for (const e of sorted) {
    if (e.b.state !== FREE || e.s.state !== FREE) continue;
    if (ctx.rejected.has(matchKey([e.b.id], [e.s.id]))) continue;
    let anyOther = false;
    let ambiguous = false;
    let interchangeable = false;
    for (const f of byBank.get(e.b.idx) ?? []) {
      if (f === e || f.s.state !== FREE) continue;
      anyOther = true;
      if (f.base >= e.base - th.ambiguityGap) {
        if (Math.abs(f.base - e.base) < 1e-9 && equivalent(f.s, e.s)) {
          interchangeable = true;
          swappable.add(f.s);
        } else ambiguous = true;
      }
    }
    for (const f of bySale.get(e.s.idx) ?? []) {
      if (f === e || f.b.state !== FREE) continue;
      anyOther = true;
      if (f.base >= e.base - th.ambiguityGap) {
        if (Math.abs(f.base - e.base) < 1e-9 && equivalent(f.b, e.b)) {
          interchangeable = true;
          swappable.add(f.b);
        } else ambiguous = true;
      }
    }
    const adjustments: ScoreAdjustment[] = [];
    if (!anyOther) adjustments.push(ADJ.unique);
    if (ambiguous) adjustments.push(ADJ.ambiguous);
    const score = finalScore(e.base, adjustments);
    if (score < minScore) continue;
    const status: MatchStatus = opts.allowAuto && !e.noAuto && !ambiguous && score >= th.auto ? 'auto' : 'suggested';
    e.b.state = MATCHED;
    e.s.state = MATCHED;
    const swapped = interchangeable || swappable.has(e.b) || swappable.has(e.s);
    out.push({ edge: e, status, score, adjustments, interchangeable: swapped && !ambiguous });
  }
  return out;
}

/** Construye el match y marca sus ítems como emparejados. */
export function buildMatch(
  ctx: EngineContext,
  m: {
    pass: PassId;
    bank: readonly Item[];
    sales: readonly Item[];
    status: MatchStatus;
    score: number;
    parts: Parts;
    adjustments: ScoreAdjustment[];
    expected: number;
    interchangeable?: boolean;
    alternatives?: number;
    inheritedFrom?: string;
  },
): EngineMatch {
  const bankIds = m.bank.map((x) => x.id);
  const salesIds = m.sales.map((x) => x.id);
  const bankAmount = m.bank.reduce((t, x) => t + x.amountCents, 0);
  const salesAmount = m.sales.reduce((t, x) => t + x.amountCents, 0);
  const days = [...m.bank, ...m.sales].map((x) => x.day);
  const maxBankDay = Math.max(...m.bank.map((x) => x.day));
  const minSaleDay = Math.min(...m.sales.map((x) => x.day));
  for (const x of [...m.bank, ...m.sales]) x.state = MATCHED;
  const kind = m.bank.length === 1 ? (m.sales.length === 1 ? '1:1' : '1:N') : 'N:1';
  ctx.stats.matchedByPass[m.pass]++;
  if (m.status === 'auto') ctx.stats.autoMatches++;
  else if (m.status === 'suggested') ctx.stats.suggestedMatches++;
  const out: EngineMatch = {
    key: matchKey(bankIds, salesIds),
    pass: m.pass,
    kind,
    status: m.status,
    score: m.score,
    breakdown: breakdown(m.parts, m.adjustments),
    bankIds,
    salesIds,
    bankAmountCents: bankAmount,
    salesAmountCents: salesAmount,
    expectedCents: m.expected,
    diffCents: bankAmount - m.expected,
    currency: m.bank[0]?.currency ?? m.sales[0]?.currency ?? '',
    dayMin: Math.min(...days),
    dayDiff: maxBankDay - minSaleDay,
    interchangeable: m.interchangeable ?? false,
    alternatives: m.alternatives ?? 0,
  };
  if (m.inheritedFrom) out.inheritedFrom = m.inheritedFrom;
  return out;
}

export function decisionToMatch(ctx: EngineContext, d: Decision): EngineMatch {
  return buildMatch(ctx, {
    pass: d.edge.pass,
    bank: [d.edge.b],
    sales: [d.edge.s],
    status: d.status,
    score: d.score,
    parts: d.edge.parts,
    adjustments: d.adjustments,
    expected: d.edge.expected,
    interchangeable: d.interchangeable,
  });
}
