import { parseCardInfo, type EngineTx } from '../../src/engine/index.js';
import { foldText, normalizeRef } from '../../src/lib/normalize/reference.js';
import { periodDayRange } from '../../src/lib/normalize/dates.js';
import { rowKey } from '../../src/lib/normalize/rowKey.js';
import type { DemoData } from '../demo/model.js';

/**
 * Atajo sin Mongo para iterar rápido (`npm run accuracy -- --engine-only`): convierte las filas del
 * generador en `EngineTx` aplicando la misma normalización de referencias que el worker
 * `normalize` (referencia + descripción) y la misma marca de duplicados (contenido idéntico en el
 * archivo). La medición oficial importa los archivos por el pipeline real (F1).
 */
export function demoToEngineTx(data: DemoData): { bank: EngineTx[]; sales: EngineTx[]; keyOf: Map<string, string> } {
  const { startDay, endDay } = periodDayRange(data.truth.period);
  const keyOf = new Map<string, string>();
  const build = (
    source: 'bank' | 'sales',
    rows: { rowNo: number; day: number; amountCents: number; reference: string; description: string }[],
  ): EngineTx[] => {
    const seen = new Map<string, string>();
    return rows.map((r) => {
      const id = rowKey(source, r.rowNo);
      keyOf.set(id, id);
      const ref = normalizeRef([r.reference, r.description].filter(Boolean).join(' '));
      const content = [source, 'GTQ', r.day, r.amountCents, foldText(r.reference), foldText(r.description)].join('|');
      const dupOf = seen.get(content);
      if (dupOf === undefined) seen.set(content, id);
      const card = ref.channel === 'card' && source === 'sales' ? parseCardInfo(r.description) : { cardType: null, installments: 1 };
      const tx: EngineTx = {
        id,
        importId: source,
        rowNo: r.rowNo,
        day: r.day,
        amountCents: r.amountCents,
        currency: 'GTQ',
        channel: ref.channel,
        processor: ref.processor,
        cardType: card.cardType,
        installments: card.installments,
        refText: ref.refText,
        refNums: ref.refNums,
        refSig: ref.refSig,
        outOfPeriod: r.day < startDay || r.day >= endDay,
      };
      if (dupOf !== undefined) tx.dupOf = dupOf;
      return tx;
    });
  };
  return { bank: build('bank', data.bank), sales: build('sales', data.sales), keyOf };
}
