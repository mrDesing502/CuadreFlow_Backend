import { normalizeRef } from '../../lib/normalize/reference.js';
import { ymdToDay } from '../../lib/normalize/dates.js';
import { parseCardInfo } from '../cardInfo.js';
import { runEngineAll } from '../engine.js';
import { mergeEngineSettings, type EngineSettingsOverrides } from '../settings.js';
import type { EngineInput, EngineMatch, EngineTx, StageResult } from '../types.js';

/** Utilidades de prueba del motor: filas a partir de texto, como las deja el normalizador. */

export const D = (d: number) => ymdToDay(2026, 11, d) ?? 0; // noviembre 2026; el 2 es lunes
export const PERIOD = { startDay: D(1), endDay: (ymdToDay(2026, 12, 1) ?? 0) };

let seq = 0;
export function tx(side: 'bank' | 'sales', day: number, amountCents: number, text = '', extra: Partial<EngineTx> = {}): EngineTx {
  seq++;
  const ref = normalizeRef(text);
  const card = side === 'sales' && ref.channel === 'card' ? parseCardInfo(text) : { cardType: null, installments: 1 };
  return {
    id: `${side}${String(seq).padStart(6, '0')}`,
    importId: side,
    rowNo: seq + 1,
    day,
    amountCents,
    currency: 'GTQ',
    channel: ref.channel,
    processor: ref.processor,
    cardType: card.cardType,
    installments: card.installments,
    refText: ref.refText,
    refNums: ref.refNums,
    refSig: ref.refSig,
    ...extra,
  };
}

export function run(bank: EngineTx[], sales: EngineTx[], over: EngineSettingsOverrides = {}, input: Partial<EngineInput> = {}) {
  const settings = mergeEngineSettings({ fuzzy: { commonTokenMinCount: 1000 }, ...over });
  const res = runEngineAll({ bank, sales, settings, period: PERIOD, ...input });
  const matches = res.stages.flatMap((s: StageResult) => s.matches);
  const alerts = res.stages.flatMap((s: StageResult) => s.alerts);
  const find = (id: string): EngineMatch | undefined => matches.find((m) => m.bankIds.includes(id) || m.salesIds.includes(id));
  return { ...res, matches, alerts, find };
}
