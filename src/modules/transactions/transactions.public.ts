import type { TransactionDoc } from './transactions.model.js';

/** Solo campos no sensibles (sin hashes ni contraparte). */
export function toPublicTx(t: TransactionDoc) {
  return {
    id: t._id.toString(),
    source: t.source,
    rowNo: t.rowNo,
    day: t.day,
    amountCents: t.amountCents,
    currency: t.currency,
    refRaw: t.refRaw ?? null,
    description: t.description ?? null,
    channel: t.channel ?? null,
    processor: t.processor ?? null,
  };
}

export type PublicTx = ReturnType<typeof toPublicTx>;
