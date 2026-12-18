import { EXCLUDED, FREE, type EngineContext } from '../context.js';
import { makeAlert } from '../alerts.js';
import { formatDay, formatQ } from '../format.js';
import type { EngineAlert } from '../types.js';

/**
 * P0 — pre-filtros (03 §2.4). Saca del juego, antes de cualquier pasada:
 * - duplicados exactos (marcados por F1 con `dup`), salvo el original → alerta `duplicado`;
 * - cargos bancarios (débitos) cuando no hay ventas negativas que puedan explicarlos →
 *   categoría `cargo_bancario`, sin alerta.
 */
export function p0Filters(ctx: EngineContext): EngineAlert[] {
  const alerts: EngineAlert[] = [];
  for (const side of [ctx.bank, ctx.sales]) {
    const byId = new Map(side.map((x) => [x.id, x]));
    for (const it of side) {
      if (it.dupOf === undefined || it.state !== FREE) continue;
      it.state = EXCLUDED;
      ctx.stats.duplicates++;
      const orig = it.dupOf ? byId.get(it.dupOf) : undefined;
      const txIds = orig ? [it.id, orig.id] : [it.id];
      const where = it.side === 'bank' ? 'del banco' : 'de ventas';
      alerts.push(
        makeAlert(ctx, {
          type: 'duplicado',
          amountCents: Math.abs(it.amountCents),
          currency: it.currency,
          txIds,
          day: it.day,
          code: 'DUPLICATE_ROW',
          message: `Fila ${where} idéntica a la fila ${orig ? orig.rowNo : '(otro import)'}: ${formatQ(it.amountCents)} del ${formatDay(it.day)}`,
          params: { rowNo: it.rowNo, ofRowNo: orig?.rowNo ?? 0 },
        }),
      );
    }
  }

  // Débitos del banco sin ventas negativas posibles en esa moneda: comisiones, ISR, cargos.
  const negativeSales = new Set(ctx.sales.filter((s) => s.amountCents < 0 && s.state === FREE).map((s) => s.currency));
  for (const b of ctx.bank) {
    if (b.state !== FREE || b.amountCents >= 0 || negativeSales.has(b.currency)) continue;
    b.state = EXCLUDED;
    ctx.stats.ignoredCharges++;
  }
  return alerts;
}
