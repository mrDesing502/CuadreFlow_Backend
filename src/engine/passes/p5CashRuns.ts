import { buildMatch } from '../assign.js';
import { compareItems, EXCLUDED, FREE, matchKey, push, type EngineContext, type Item } from '../context.js';
import { formatQ } from '../format.js';
import { ADJ, baseScore, finalScore, makeParts } from '../score.js';
import type { EngineMatch, ScoreAdjustment } from '../types.js';

/**
 * P5 — cortes de caja (depósitos de efectivo, 1:N). Un depósito agrupa ventas en efectivo
 * CONSECUTIVAS del mismo día (el archivo de ventas va en orden cronológico; el corte de caja cubre
 * un tramo de facturas). Sin esta restricción el problema no tiene solución única: con cientos de
 * ventas en efectivo por día, decenas de combinaciones suman cualquier monto.
 *
 * Por cada día de venta se arma la secuencia de ventas en efectivo (orden de fila) y se buscan
 * tramos de 1–`maxItems` ventas (o con un hueco interno: una venta que nunca se depositó) cuya
 * suma coincide con algún depósito libre de la ventana. Luego una programación dinámica elige la
 * partición de la secuencia que cubre más ventas: los tramos casuales que cruzan el borde de dos
 * cortes reales pierden porque romperían los cortes vecinos. Un tramo es seguro si ningún otro
 * tramo de alguna partición óptima comparte sus ventas; si no, queda sugerido.
 */

interface Window {
  /** Posiciones [start, end) en la secuencia. */
  start: number;
  end: number;
  /** Posición saltada (hueco) o −1. */
  skip: number;
  items: Item[];
  sum: number;
  deposits: Item[];
}

const ROUNDS = 3;

export function cashRuns(ctx: EngineContext): EngineMatch[] {
  if (!ctx.settings.cashRuns.enabled) return [];
  const out: EngineMatch[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const got = runRound(ctx);
    if (got.length === 0) break;
    out.push(...got);
  }
  return out;
}

function runRound(ctx: EngineContext): EngineMatch[] {
  const { maxItems } = ctx.settings.subsetSum;
  const maxGap = Math.max(0, Math.min(1, ctx.settings.cashRuns.maxGap));
  const lagMax = ctx.settings.window.lagMaxDays;
  const lagMin = ctx.settings.window.lagMin;

  // Depósitos libres por moneda y monto (claves numéricas: esto corre millones de veces).
  const deposits = new Map<string, Map<number, Item[]>>();
  for (const b of ctx.bank) {
    if (b.state !== FREE || b.channel !== 'cash' || b.amountCents <= 0) continue;
    const byAmount = deposits.get(b.currency) ?? deposits.set(b.currency, new Map()).get(b.currency);
    if (byAmount) push(byAmount, b.amountCents, b);
  }
  if (deposits.size === 0) return [];
  const seqs = new Map<string, Item[]>();
  for (const s of ctx.sales) {
    if (s.state === EXCLUDED || s.channel !== 'cash' || s.amountCents <= 0) continue;
    push(seqs, `${s.currency}|${s.day}`, s);
  }

  /** Depósitos libres con ese monto (± tolerancia) cuya fecha encaja con el día de venta. */
  const depositsFor = (byAmount: Map<number, Item[]>, sum: number, _k: number, saleDay: number): Item[] => {
    const tol = 0; // el depósito de efectivo es exacto: con tolerancia por ítem aparecían ventanas casuales
    let found: Item[] | null = null;
    for (let v = sum - tol; v <= sum + tol; v++) {
      const list = byAmount.get(v);
      if (!list) continue;
      for (const b of list) {
        if (b.state !== FREE) continue;
        const lag = b.day - saleDay;
        if (lag < lagMin || ctx.bizLag(saleDay, b.day) > lagMax) continue;
        (found ??= []).push(b);
      }
    }
    return found ?? [];
  };
  const notRejected = (deps: Item[], items: Item[]) =>
    ctx.rejected.size === 0 ? deps : deps.filter((b) => !ctx.rejected.has(matchKey([b.id], items.map((x) => x.id))));

  interface Chosen {
    w: Window;
    certain: boolean;
  }
  const chosen: Chosen[] = [];
  for (const [key, list] of [...seqs].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const seq = list.sort(compareItems);
    const byAmount = deposits.get(key.split('|')[0] ?? '');
    if (!byAmount) continue;
    const day = seq[0]?.day ?? 0;
    const m = seq.length;
    const windows: Window[] = [];
    for (let i = 0; i < m; i++) {
      let sum = 0;
      for (let j = i; j < m && j - i < maxItems + maxGap; j++) {
        const x = seq[j];
        if (!x || x.state !== FREE) break; // un tramo no puede contener ventas ya emparejadas
        sum += x.amountCents;
        const span = j - i + 1;
        if (span <= maxItems) {
          const found = depositsFor(byAmount, sum, span, day);
          if (found.length > 0) {
            const items = seq.slice(i, j + 1);
            const deps = notRejected(found, items);
            if (deps.length > 0) windows.push({ start: i, end: j + 1, skip: -1, items, sum, deposits: deps });
          }
        }
        if (maxGap > 0 && span >= 3 && span - 1 <= maxItems) {
          for (let k = i + 1; k < j; k++) {
            const v = sum - (seq[k]?.amountCents ?? 0);
            const found = depositsFor(byAmount, v, span - 1, day);
            if (found.length === 0) continue;
            const items = seq.slice(i, j + 1).filter((_, idx) => idx !== k - i);
            const deps = notRejected(found, items);
            if (deps.length > 0) windows.push({ start: i, end: j + 1, skip: k, items, sum: v, deposits: deps });
          }
        }
      }
    }
    if (windows.length === 0) continue;

    // DP: f[p] = máximo de ventas cubiertas en el prefijo [0, p); b[p] = en el sufijo [p, m).
    const endingAt = new Map<number, Window[]>();
    const startingAt = new Map<number, Window[]>();
    for (const w of windows) {
      push(endingAt, w.end, w);
      push(startingAt, w.start, w);
    }
    const f = new Int32Array(m + 1);
    for (let p = 1; p <= m; p++) {
      let best = f[p - 1] ?? 0;
      for (const w of endingAt.get(p) ?? []) best = Math.max(best, (f[w.start] ?? 0) + w.items.length);
      f[p] = best;
    }
    const g = new Int32Array(m + 1);
    for (let p = m - 1; p >= 0; p--) {
      let best = g[p + 1] ?? 0;
      for (const w of startingAt.get(p) ?? []) best = Math.max(best, (g[w.end] ?? 0) + w.items.length);
      g[p] = best;
    }
    const opt = f[m] ?? 0;
    // Tramos que participan en alguna partición óptima.
    const optimal = windows.filter((w) => (f[w.start] ?? 0) + w.items.length + (g[w.end] ?? 0) === opt);
    // Reconstrucción determinista de una partición óptima (de atrás hacia adelante).
    const picked: Window[] = [];
    let p = m;
    while (p > 0) {
      const cands = (endingAt.get(p) ?? [])
        .filter((w) => (f[w.start] ?? 0) + w.items.length === f[p] && optimal.includes(w))
        .sort((x, y) => Number(x.skip >= 0) - Number(y.skip >= 0) || x.start - y.start);
      const w = cands[0];
      if (w && (f[p - 1] ?? 0) !== f[p]) {
        picked.push(w);
        p = w.start;
      } else p -= 1;
    }
    const cover = new Map<Item, number>();
    for (const w of optimal) for (const x of w.items) cover.set(x, (cover.get(x) ?? 0) + 1);
    for (const w of picked.reverse()) {
      // Seguro: ningún otro tramo óptimo comparte sus ventas.
      const certain = w.items.every((x) => cover.get(x) === 1);
      chosen.push({ w, certain });
    }
  }

  // Un depósito reclamado por varios tramos: gana el seguro, luego el de menor desfase.
  const claims = new Map<Item, number>();
  for (const c of chosen) for (const b of c.w.deposits) claims.set(b, (claims.get(b) ?? 0) + 1);
  // Un depósito casi nunca tarda más que el resto: ante el mismo monto exacto gana el tramo más cercano.
  const lagOf = (c: Chosen) => {
    const first = c.w.items[0] as Item;
    return Math.min(...c.w.deposits.map((b) => ctx.bizLag(first.day, b.day)));
  };
  chosen.sort(
    (x, y) =>
      lagOf(x) - lagOf(y) ||
      Number(y.certain) - Number(x.certain) ||
      x.w.deposits.length - y.w.deposits.length ||
      compareItems(x.w.items[0] as Item, y.w.items[0] as Item),
  );
  const out: EngineMatch[] = [];
  for (const c of chosen) {
    if (c.w.items.some((x) => x.state !== FREE)) continue;
    const deps = c.w.deposits
      .filter((b) => b.state === FREE)
      .sort((x, y) => Math.abs(x.day - (c.w.items[0]?.day ?? 0)) - Math.abs(y.day - (c.w.items[0]?.day ?? 0)) || compareItems(x, y));
    const b = deps[0];
    if (!b) continue;
    const unique = c.certain && deps.length === 1 && (claims.get(b) ?? 0) === 1;
    out.push(runMatch(ctx, b, c.w, unique, unique ? 0 : Math.max(deps.length - 1, (claims.get(b) ?? 1) - 1, 1)));
  }
  return out;
}

function runMatch(ctx: EngineContext, b: Item, w: Window, unique: boolean, alternatives: number): EngineMatch {
  const first = w.items[0];
  const date = first ? ctx.dateScore(b, first) : { s: 0, detail: '' };
  const rows = w.items.map((x) => x.rowNo);
  const parts = makeParts(ctx.settings.weights, {
    amount: [1, `Depósito ${formatQ(b.amountCents)} = ${w.items.length} ventas en efectivo (${formatQ(w.sum)})`],
    date: [date.s, date.detail],
    reference: [
      0.5,
      `Corte de caja: ventas consecutivas (filas ${rows[0]}–${rows[rows.length - 1]}${w.skip >= 0 ? ', con una venta intermedia sin depositar' : ''})`,
    ],
    commission: [1, 'Efectivo: sin comisión'],
  });
  const adjustments: ScoreAdjustment[] = [];
  if (unique) adjustments.push(ADJ.unique);
  else adjustments.push({ points: -10, reason: 'Otro tramo u otro depósito también encaja' });
  const score = finalScore(baseScore(parts), adjustments);
  const status = unique && score >= ctx.settings.thresholds.auto ? 'auto' : 'suggested';
  return buildMatch(ctx, { pass: 'P5', bank: [b], sales: w.items, status, score, parts, adjustments, expected: w.sum, alternatives });
}
