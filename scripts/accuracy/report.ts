import type { AccuracyReport } from './metrics.js';

/** Formato de consola del reporte de precisión. */

const pct = (x: number) => `${(x * 100).toFixed(2)} %`;

export function formatRow(label: string, r: AccuracyReport, ms: number): string {
  return [
    label.padEnd(18),
    `auto ${pct(r.autoRate).padStart(8)}`,
    `filas ${pct(r.autoRowRate).padStart(8)}`,
    `prec ${pct(r.autoPrecision).padStart(8)} (${r.autoTotal - r.autoCorrect} FP/${r.autoTotal})`,
    `sug ${pct(r.suggestedPrecision).padStart(8)} (${r.suggestedTotal})`,
    `det ${pct(r.detectionRate).padStart(8)} [any ${pct(r.detectionAnyRate)}]`,
    `falsas ${pct(r.falseAlarmRate)} (${r.falseAlarms}/${r.alerts})`,
    `${(ms / 1000).toFixed(1)} s`,
  ].join(' | ');
}

export function formatDetail(r: AccuracyReport): string {
  const lines: string[] = [];
  const kinds = Object.entries(r.byKind)
    .map(([k, v]) => `${k} ${v.auto}/${v.groups} (${pct(v.groups ? v.auto / v.groups : 0)})`)
    .join(' · ');
  lines.push(`    grupos por tipo: ${kinds}`);
  const passes = Object.entries(r.byPass)
    .map(([p, v]) => `${p}: auto ${v.autoOk}/${v.auto}, sug ${v.suggestedOk}/${v.suggested}`)
    .join(' · ');
  lines.push(`    matriz por pasada (correctos/total): ${passes}`);
  if (r.autoInterchangeable) lines.push(`    autos correctos por intercambio de indistinguibles: ${r.autoInterchangeable}`);
  const missed = Object.entries(r.missedByType).map(([t, n]) => `${t} ${n}`).join(' · ');
  if (missed) lines.push(`    errores no detectados por tipo: ${missed}`);
  if (r.pending) lines.push(`    pendientes de acreditación (no son alerta): ${r.pending}`);
  return lines.join('\n');
}
