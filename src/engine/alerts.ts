import { FREE, type EngineContext, type Item } from './context.js';
import { lastDayWithin } from './calendar.js';
import { formatDay, formatQ } from './format.js';
import type { AlertType, EngineAlert, Severity } from './types.js';

/** Severidad base por tipo (03 §7.1). */
const BASE_RANK: Record<AlertType, number> = {
  monto_alterado: 2,
  duplicado: 2,
  pago_no_reportado: 1,
  venta_sin_cobro: 1,
  fecha_fuera_de_rango: 1,
  pendiente_acreditacion: 1,
};
const LEVELS: readonly Severity[] = ['low', 'medium', 'high', 'critical'];

/** severidad = max(base del tipo, nivel por monto). `pendiente_acreditacion` siempre es baja. */
export function severityOf(ctx: EngineContext, type: AlertType, amountCents: number): { severity: Severity; severityRank: number } {
  const s = ctx.settings.severity;
  const abs = Math.abs(amountCents);
  const byAmount = abs >= s.criticalFromCents ? 4 : abs >= s.highFromCents ? 3 : abs >= s.mediumFromCents ? 2 : 1;
  const rank = type === 'pendiente_acreditacion' ? 1 : Math.max(BASE_RANK[type], byAmount);
  return { severity: LEVELS[rank - 1] ?? 'low', severityRank: rank };
}

export function makeAlert(
  ctx: EngineContext,
  a: {
    type: AlertType;
    amountCents: number;
    currency: string;
    txIds: string[];
    day: number;
    code: string;
    message: string;
    params?: Record<string, string | number | boolean>;
    matchKey?: string;
    carried?: boolean;
  },
): EngineAlert {
  ctx.stats.alertsByType[a.type]++;
  const out: EngineAlert = {
    type: a.type,
    ...severityOf(ctx, a.type, a.amountCents),
    amountCents: Math.abs(a.amountCents),
    currency: a.currency,
    txIds: a.txIds,
    day: a.day,
    reason: { code: a.code, message: a.message, params: a.params ?? {} },
  };
  if (a.matchKey) out.matchKey = a.matchKey;
  if (a.carried) out.carried = true;
  return out;
}

const refLabel = (b: Item) => (b.refText ? b.refText : b.refNums[0] ? `ref. ${b.refNums[0]}` : 'sin referencia');

/**
 * Lo que sigue libre tras P5 (03 §7): abonos → `pago_no_reportado`; ventas → `venta_sin_cobro`,
 * salvo canales que no pasan por banco y ventas cuyo plazo de acreditación termina después del
 * cierre (`pendiente_acreditacion`, pasan al período siguiente). Débitos sin pareja son cargos
 * bancarios y las filas de banco de otro período se concilian en el suyo: ninguno alerta.
 */
export function leftoverAlerts(ctx: EngineContext): EngineAlert[] {
  const out: EngineAlert[] = [];
  const w = ctx.settings.window.lagMaxDays;
  for (const b of ctx.bank) {
    if (b.state !== FREE) continue;
    if (b.amountCents < 0) {
      ctx.stats.ignoredCharges++;
      continue;
    }
    // Lo arrastrado nace en el mes anterior a propósito: nunca cuenta como fuera de período.
    if (!b.carried && (b.outOfPeriod || b.day < ctx.period.startDay || b.day >= ctx.period.endDay)) {
      ctx.stats.outOfPeriodUnmatched++;
      continue;
    }
    out.push(
      makeAlert(ctx, {
        type: 'pago_no_reportado',
        amountCents: b.amountCents,
        currency: b.currency,
        txIds: [b.id],
        day: b.day,
        code: 'NO_SALE_MATCH',
        message: `Abono de ${formatQ(b.amountCents)} del ${formatDay(b.day)} (${refLabel(b)}) sin venta registrada en ±${w} días hábiles`,
        params: { windowDays: w },
        carried: b.carried === true,
      }),
    );
  }
  const nonBank = new Set(ctx.settings.nonBankChannels);
  for (const s of ctx.sales) {
    if (s.state !== FREE || nonBank.has(s.channel)) continue;
    const proc = s.channel === 'card' ? ctx.processorOf(s.processor) : undefined;
    const lagMax = proc ? proc.settlement.daysMax : s.channel === 'card' ? maxDays(ctx) : w;
    const pending = lastDayWithin(s.day, lagMax, ctx.holidays) >= ctx.period.endDay;
    out.push(
      makeAlert(ctx, {
        type: pending ? 'pendiente_acreditacion' : 'venta_sin_cobro',
        amountCents: s.amountCents,
        currency: s.currency,
        txIds: [s.id],
        day: s.day,
        code: pending ? 'PENDING_SETTLEMENT' : 'NO_BANK_MATCH',
        message: pending
          ? `Venta por ${formatQ(s.amountCents)} del ${formatDay(s.day)}: su plazo de acreditación (${lagMax} días hábiles) termina después del cierre; pasa al período siguiente`
          : `Venta por ${formatQ(s.amountCents)} del ${formatDay(s.day)} sin acreditación en el banco`,
        params: { lagMaxDays: lagMax },
        carried: s.carried === true,
      }),
    );
  }
  return out;
}

function maxDays(ctx: EngineContext): number {
  return Math.max(ctx.settings.window.lagMaxDays, ...ctx.settings.commissions.processors.map((p) => p.settlement.daysMax));
}
