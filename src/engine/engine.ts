import { buildMatch } from './assign.js';
import { leftoverAlerts } from './alerts.js';
import { EngineContext, FREE, type Item } from './context.js';
import { makeParts } from './score.js';
import { p0Filters } from './passes/p0Filters.js';
import { oneToOneStage, toleranceStage } from './passes/p1p3aOneToOne.js';
import { p3bBatch } from './passes/p3bBatch.js';
import { p4Fuzzy } from './passes/p4Fuzzy.js';
import { p5Subset } from './passes/p5Subset.js';
import type { EngineInput, EngineMatch, EngineStats, StageResult } from './types.js';

/**
 * Motor de matching (03 §2). Puro: misma entrada → misma salida (orden estable y desempates
 * explícitos). Es un generador: entrega el resultado de cada etapa para que el worker lo escriba
 * (bulkWrite por pasada) y ceda el event loop entre etapas.
 *
 *   manual (decisiones heredadas) → P0 filtros → P1/P2/P3a 1:1 → P3b lote → P5 subset + P2 con tolerancia → P4 fuzzy
 *   → alertas de lo que quedó libre.
 */
export function* runEngine(input: EngineInput, opts: { now?: () => number } = {}): Generator<StageResult, EngineStats> {
  const now = opts.now ?? Date.now;
  const ctx = new EngineContext(input);

  yield { stage: 'manual', matches: inheritConfirmed(ctx, input), alerts: [] };
  yield { stage: 'P0', matches: [], alerts: p0Filters(ctx) };
  yield { stage: 'P1-P3a', matches: oneToOneStage(ctx), alerts: [] };
  yield { stage: 'P3b', matches: p3bBatch(ctx), alerts: [] };
  const subsets = p5Subset(ctx, now() + ctx.settings.subsetSum.wallClockMs);
  yield { stage: 'P5', matches: [...subsets, ...toleranceStage(ctx)], alerts: [] };
  const fuzzy = p4Fuzzy(ctx);
  yield { stage: 'P4', matches: fuzzy.matches, alerts: fuzzy.alerts };
  yield { stage: 'leftovers', matches: [], alerts: leftoverAlerts(ctx) };
  return ctx.stats;
}

/** Ejecuta todo de una vez (tests, bench y accuracy sin Mongo). */
export function runEngineAll(input: EngineInput): { stages: StageResult[]; stats: EngineStats } {
  const stages: StageResult[] = [];
  const it = runEngine(input);
  for (;;) {
    const r = it.next();
    if (r.done) return { stages, stats: r.value };
    stages.push(r.value);
  }
}

/**
 * Matches confirmados en la corrida anterior (02 §4.4): si sus transacciones siguen existiendo y
 * libres, se insertan primero (`pass: manual`) y salen del pool.
 */
function inheritConfirmed(ctx: EngineContext, input: EngineInput): EngineMatch[] {
  const bankById = new Map(ctx.bank.map((x) => [x.id, x]));
  const salesById = new Map(ctx.sales.map((x) => [x.id, x]));
  const out: EngineMatch[] = [];
  for (const d of input.decisions ?? []) {
    if (d.status !== 'confirmed') continue;
    const bank = d.bankIds.map((id) => bankById.get(id));
    const sales = d.salesIds.map((id) => salesById.get(id));
    if (bank.length === 0 || sales.length === 0) continue;
    if (bank.some((x) => !x || x.state !== FREE) || sales.some((x) => !x || x.state !== FREE)) continue;
    const b = bank as Item[];
    const s = sales as Item[];
    const total = s.reduce((t, x) => t + x.amountCents, 0);
    const parts = makeParts(ctx.settings.weights, {
      amount: [1, 'Confirmado manualmente'],
      date: [1, 'Confirmado manualmente'],
      reference: [1, 'Confirmado manualmente'],
      commission: [1, 'Confirmado manualmente'],
    });
    out.push(
      buildMatch(ctx, {
        pass: 'manual',
        bank: b,
        sales: s,
        status: 'confirmed',
        score: 100,
        parts,
        adjustments: [],
        expected: total,
        inheritedFrom: d.matchId,
      }),
    );
  }
  return out;
}
