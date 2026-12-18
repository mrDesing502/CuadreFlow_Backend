import type { GroundTruth, TruthGroup } from '../demo/model.js';

/**
 * Métricas de precisión del motor contra el ground truth del demo (03 §8.2). Puro: recibe los
 * matches y alertas ya traducidos a `rowKey` (`bank:r12`, `sales:r7`).
 */

export interface EvalMatch {
  pass: string;
  status: 'auto' | 'suggested' | 'confirmed';
  bank: string[];
  sales: string[];
}

export interface EvalAlert {
  type: string;
  keys: string[];
}

export interface PassRow {
  auto: number;
  autoOk: number;
  suggested: number;
  suggestedOk: number;
}

export interface AccuracyReport {
  groups: number;
  groupRows: number;
  autoGroups: number;
  autoRate: number;
  autoRowRate: number;
  autoTotal: number;
  autoCorrect: number;
  /** Autos correctos solo por intercambio de pares indistinguibles (03 §8.2, se reporta aparte). */
  autoInterchangeable: number;
  autoPrecision: number;
  suggestedTotal: number;
  suggestedCorrect: number;
  suggestedPrecision: number;
  errors: number;
  detectedTyped: number;
  detectedAny: number;
  detectionRate: number;
  detectionAnyRate: number;
  missedByType: Record<string, number>;
  alerts: number;
  falseAlarms: number;
  falseAlarmRate: number;
  pending: number;
  byPass: Record<string, PassRow>;
  byKind: Record<string, { groups: number; auto: number }>;
  /** Ejemplos de fallos para depurar (no se usan para calibrar a ciegas). */
  samples: { autoFp: EvalMatch[]; missed: { type: string; keys: string[] }[]; falseAlarms: EvalAlert[] };
}

const setKey = (bank: readonly string[], sales: readonly string[]) => `${[...bank].sort().join(',')}|${[...sales].sort().join(',')}`;

export function evaluate(
  truth: GroundTruth,
  matches: readonly EvalMatch[],
  alerts: readonly EvalAlert[],
  rowInfo: ReadonlyMap<string, { day: number; amountCents: number }>,
): AccuracyReport {
  const groupByKey = new Map<string, TruthGroup>();
  const groupOfRow = new Map<string, TruthGroup>();
  for (const g of truth.groups) {
    groupByKey.set(setKey(g.bank, g.sales), g);
    for (const k of [...g.bank, ...g.sales]) groupOfRow.set(k, g);
  }

  /** 1:1 cruzado entre grupos indistinguibles (mismo canal, día y monto de venta): no es error contable. */
  const interchangeableOk = (m: EvalMatch): boolean => {
    if (m.bank.length !== 1 || m.sales.length !== 1) return false;
    const gb = groupOfRow.get(m.bank[0] ?? '');
    const gs = groupOfRow.get(m.sales[0] ?? '');
    if (!gb?.interchangeable || !gs?.interchangeable || gb.channel !== gs.channel) return false;
    const trueSale = rowInfo.get(gb.sales[0] ?? '');
    const sale = rowInfo.get(m.sales[0] ?? '');
    return !!trueSale && !!sale && trueSale.day === sale.day && trueSale.amountCents === sale.amountCents;
  };

  const byPass: Record<string, PassRow> = {};
  const row = (p: string) => (byPass[p] ??= { auto: 0, autoOk: 0, suggested: 0, suggestedOk: 0 });
  const autoGroupIds = new Set<string>();
  const resolvedGroupIds = new Set<string>();
  let autoTotal = 0;
  let autoCorrect = 0;
  let autoInterchangeable = 0;
  let suggestedTotal = 0;
  let suggestedCorrect = 0;
  const autoFp: EvalMatch[] = [];
  for (const m of matches) {
    const exact = groupByKey.get(setKey(m.bank, m.sales));
    const swap = !exact && interchangeableOk(m);
    const ok = !!exact || swap;
    if (exact) resolvedGroupIds.add(exact.id);
    if (m.status === 'auto') {
      autoTotal++;
      row(m.pass).auto++;
      if (ok) {
        autoCorrect++;
        row(m.pass).autoOk++;
        if (swap) autoInterchangeable++;
        const g = exact ?? groupOfRow.get(m.bank[0] ?? '');
        if (g) autoGroupIds.add(g.id);
      } else autoFp.push(m);
    } else if (m.status === 'suggested') {
      suggestedTotal++;
      row(m.pass).suggested++;
      if (ok) {
        suggestedCorrect++;
        row(m.pass).suggestedOk++;
      }
    }
  }

  const byKind: AccuracyReport['byKind'] = {};
  let groupRows = 0;
  let autoRows = 0;
  for (const g of truth.groups) {
    const k = (byKind[g.kind] ??= { groups: 0, auto: 0 });
    k.groups++;
    const rows = g.bank.length + g.sales.length;
    groupRows += rows;
    if (autoGroupIds.has(g.id)) {
      k.auto++;
      autoRows += rows;
    }
  }

  // Detección de errores sembrados: una alerta del tipo esperado que referencia todos sus ids.
  const alertsByKey = new Map<string, EvalAlert[]>();
  for (const a of alerts) for (const k of a.keys) (alertsByKey.get(k) ?? alertsByKey.set(k, []).get(k))?.push(a);
  let detectedTyped = 0;
  let detectedAny = 0;
  const missedByType: Record<string, number> = {};
  const missed: { type: string; keys: string[] }[] = [];
  const errorRows = new Set<string>();
  for (const e of truth.errors) {
    const ids = [...e.bank, ...e.sales];
    for (const k of ids) errorRows.add(k);
    const cands = alertsByKey.get(ids[0] ?? '') ?? [];
    const typed = cands.some((a) => a.type === e.type && ids.every((k) => a.keys.includes(k)));
    const any = ids.some((k) => (alertsByKey.get(k) ?? []).length > 0);
    if (typed) detectedTyped++;
    else {
      missedByType[e.type] = (missedByType[e.type] ?? 0) + 1;
      if (missed.length < 30) missed.push({ type: e.type, keys: ids });
    }
    if (any) detectedAny++;
  }

  // Falsas alarmas: alertas que no tocan ningún error sembrado ni un grupo que el motor no resolvió.
  let falseAlarms = 0;
  let realAlerts = 0;
  let pending = 0;
  const falseSamples: EvalAlert[] = [];
  for (const a of alerts) {
    if (a.type === 'pendiente_acreditacion') {
      pending++;
      continue;
    }
    realAlerts++;
    const explained = a.keys.some((k) => {
      if (errorRows.has(k)) return true;
      const g = groupOfRow.get(k);
      return !!g && !resolvedGroupIds.has(g.id);
    });
    if (!explained) {
      falseAlarms++;
      if (falseSamples.length < 20) falseSamples.push(a);
    }
  }

  const n = truth.groups.length;
  const errors = truth.errors.length;
  return {
    groups: n,
    groupRows,
    autoGroups: autoGroupIds.size,
    autoRate: n ? autoGroupIds.size / n : 0,
    autoRowRate: groupRows ? autoRows / groupRows : 0,
    autoTotal,
    autoCorrect,
    autoInterchangeable,
    autoPrecision: autoTotal ? autoCorrect / autoTotal : 1,
    suggestedTotal,
    suggestedCorrect,
    suggestedPrecision: suggestedTotal ? suggestedCorrect / suggestedTotal : 1,
    errors,
    detectedTyped,
    detectedAny,
    detectionRate: errors ? detectedTyped / errors : 1,
    detectionAnyRate: errors ? detectedAny / errors : 1,
    missedByType,
    alerts: realAlerts,
    falseAlarms,
    falseAlarmRate: realAlerts ? falseAlarms / realAlerts : 0,
    pending,
    byPass,
    byKind,
    samples: { autoFp: autoFp.slice(0, 20), missed, falseAlarms: falseSamples },
  };
}

/** Metas de 03 §8.2 (se exigen en `default`; `easy` y `hard` son informativos). */
export const TARGETS = { autoRate: 0.85, autoPrecision: 0.99, detectionRate: 1 } as const;

export function meetsTargets(r: AccuracyReport): string[] {
  const fails: string[] = [];
  if (r.autoRate < TARGETS.autoRate) fails.push(`auto ${(r.autoRate * 100).toFixed(2)} % < 85 %`);
  if (r.autoPrecision < TARGETS.autoPrecision) fails.push(`precisión ${(r.autoPrecision * 100).toFixed(2)} % < 99 %`);
  if (r.detectionRate < TARGETS.detectionRate) fails.push(`detección ${(r.detectionRate * 100).toFixed(2)} % < 100 %`);
  return fails;
}
