import { assignGreedy, buildMatch, capEdges, type Edge } from '../assign.js';
import { FREE, type EngineContext, type Item } from '../context.js';
import { makeAlert } from '../alerts.js';
import { formatDay, formatQ } from '../format.js';
import { amountS, baseScore, makeParts } from '../score.js';
import type { EngineAlert, EngineMatch } from '../types.js';
import { MAX_EDGES_PER_ITEM } from './p1p3aOneToOne.js';

type FuzzyKind = 'monto_alterado' | 'fecha_fuera_de_rango' | 'none';

interface FuzzyEdge extends Edge {
  kind: FuzzyKind;
}

/**
 * P4 — fuzzy de referencia (03 §2.4, §4.2). Candidatos por número compartido, tokens raros
 * compartidos o alias, en la ventana ampliada (lagMax + 7; un número largo se busca hasta 31
 * días) y SIN exigir monto. Aquí aparecen:
 * - `monto_alterado`: número compartido o alias, pero el monto no cuadra (ni con comisión);
 * - `fecha_fuera_de_rango`: número/alias y monto correctos, desfase fuera de la ventana.
 * Todo match de P4 es sugerido (nunca automático). Sin número ni alias, solo se sugiere si el
 * monto cuadra y el texto se parece mucho: un nombre parecido con otro monto no prueba nada.
 */
export function p4Fuzzy(ctx: EngineContext): { matches: EngineMatch[]; alerts: EngineAlert[] } {
  const w = ctx.settings.weights;
  const win = ctx.settings.window;
  const units3 = ctx.settings.tolerance.perItemCents * 3;
  const edges: FuzzyEdge[] = [];

  for (const b of ctx.bank) {
    if (b.state !== FREE || b.amountCents === 0) continue;
    const cands = new Set<Item>();
    for (const n of b.refNums) for (const s of ctx.salesByNum.get(n) ?? []) cands.add(s);
    for (const tok of b.tokens) for (const s of ctx.salesByToken.get(tok) ?? []) cands.add(s);
    for (const sig of ctx.aliases.get(b.refSig) ?? []) for (const s of ctx.salesBySig.get(sig) ?? []) cands.add(s);

    for (const s of cands) {
      if (s.state !== FREE || !ctx.compatible(b, s)) continue;
      const lagMax = ctx.lagMax(b, s);
      const lag = b.day - s.day;
      const ref = ctx.refScore(b, s);
      const longNum = ref.strong && ref.s === 1 && (ctx.sharedNum(b, s) ?? '').length >= win.strongNumMinDigits;
      const maxLag = longNum ? win.strongNumDays : lagMax + win.fuzzyExtraDays;
      if (lag < win.lagMin - win.fuzzyExtraDays || lag > maxLag) continue;
      if (!ref.strong && ref.s < ctx.settings.fuzzy.minTextSimilarity) continue;

      // Monto: venta o neto tras comisión (lo que más se acerque).
      let expected = s.amountCents;
      let commission: [number, string] = [1, 'Sin comisión que descontar'];
      let units = 0;
      if (s.channel === 'card') {
        for (const o of ctx.netOptions(s, b.processor)) {
          if (Math.abs(b.amountCents - o.net) < Math.abs(b.amountCents - expected)) {
            expected = o.net;
            units = units3;
            commission = [o.inferred ? 0.6 : 1, o.detail];
          }
        }
      }
      const residual = b.amountCents - expected;
      const tol = Math.max(units, ctx.tolFor(Math.abs(s.amountCents)));
      const sM = amountS(residual, units, tol);
      const date = ctx.dateScore(b, s, lagMax);

      let kind: FuzzyKind = 'none';
      if (sM === 0) {
        if (!ref.strong || lag > lagMax + win.fuzzyExtraDays) continue;
        kind = 'monto_alterado';
      } else if (!date.inWindow) {
        if (!ref.strong && lag > lagMax + win.fuzzyExtraDays) continue;
        kind = 'fecha_fuera_de_rango';
      }
      const parts = makeParts(w, {
        amount: [
          sM,
          sM === 0
            ? `El banco muestra ${formatQ(b.amountCents)} y se esperaba ${formatQ(expected)} (diferencia ${formatQ(residual)})`
            : `Banco ${formatQ(b.amountCents)} vs esperado ${formatQ(expected)}`,
        ],
        date: [date.s, date.detail],
        reference: [ref.s, ref.detail],
        commission,
      });
      edges.push({ b, s, pass: 'P4', parts, base: baseScore(parts), expected, residual, lag, strong: ref.strong, noAuto: true, kind });
    }
  }

  // Las referencias fuertes van primero: una boleta compartida pesa más que un texto parecido.
  const strongFirst = capEdges(edges, MAX_EDGES_PER_ITEM).sort((x, y) => Number(y.strong) - Number(x.strong));
  const decisions = assignGreedy(ctx, strongFirst, { allowAuto: false, minScore: 0 });
  const matches: EngineMatch[] = [];
  const alerts: EngineAlert[] = [];
  for (const d of decisions) {
    const e = d.edge as FuzzyEdge;
    const m = buildMatch(ctx, {
      pass: 'P4',
      bank: [e.b],
      sales: [e.s],
      status: 'suggested',
      score: d.score,
      parts: e.parts,
      adjustments: d.adjustments,
      expected: e.expected,
    });
    matches.push(m);
    const num = ctx.sharedNum(e.b, e.s);
    if (e.kind === 'monto_alterado') {
      const pct = e.expected !== 0 ? Math.round((Math.abs(e.residual) / Math.abs(e.expected)) * 10_000) / 100 : 0;
      alerts.push(
        makeAlert(ctx, {
          type: 'monto_alterado',
          amountCents: e.residual,
          currency: e.b.currency,
          txIds: [e.b.id, e.s.id],
          day: e.b.day,
          code: 'AMOUNT_MISMATCH',
          message: `${num ? `Boleta ${num}` : 'La referencia'} coincide, pero el banco muestra ${formatQ(e.b.amountCents)} y se esperaba ${formatQ(e.expected)} (diferencia ${formatQ(e.residual)}, ${pct} %)`,
          params: { bankCents: e.b.amountCents, expectedCents: e.expected, diffCents: e.residual, pct },
          matchKey: m.key,
        }),
      );
    } else if (e.kind === 'fecha_fuera_de_rango') {
      const lagMax = ctx.lagMax(e.b, e.s);
      alerts.push(
        makeAlert(ctx, {
          type: 'fecha_fuera_de_rango',
          amountCents: e.b.amountCents,
          currency: e.b.currency,
          txIds: [e.b.id, e.s.id],
          day: e.b.day,
          code: 'DATE_OUT_OF_RANGE',
          message: `Acreditado el ${formatDay(e.b.day)}, ${e.lag} días después de la venta del ${formatDay(e.s.day)} (máximo esperado ${lagMax} días hábiles)`,
          params: { lagDays: e.lag, lagMaxDays: lagMax },
          matchKey: m.key,
        }),
      );
    }
  }
  return { matches, alerts };
}
