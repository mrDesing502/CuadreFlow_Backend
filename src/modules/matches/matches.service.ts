import type { Types } from 'mongoose';
import { decodeCursor, encodeCursor } from '../../lib/http/cursor.js';
import { Errors } from '../../lib/http/errors.js';
import { reconciliationsRepo } from '../reconciliations/reconciliations.repo.js';
import { transactionsRepo } from '../transactions/transactions.repo.js';
import type { TransactionDoc } from '../transactions/transactions.model.js';
import type { MatchDoc } from './matches.model.js';
import { matchesRepo } from './matches.repo.js';
import { matchCursor, type ListMatchesQuery } from './matches.schemas.js';

const ids = (a: Types.ObjectId[]) => a.map(String);

export function toListItem(m: MatchDoc) {
  return {
    id: m._id.toString(),
    kind: m.kind,
    pass: m.pass,
    status: m.status,
    score: m.score,
    bankTxIds: ids(m.bankTxIds),
    salesTxIds: ids(m.salesTxIds),
    bankAmountCents: m.bankAmountCents,
    salesAmountCents: m.salesAmountCents,
    diffCents: m.diffCents,
    dayDiff: m.dayDiff,
    refBank: m.refBank ?? null,
    refSales: m.refSales ?? null,
    version: m.version,
  };
}

/** Solo campos no sensibles (sin hashes ni contraparte). */
function toPublicTx(t: TransactionDoc) {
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

export const matchesService = {
  /** GET /reconciliations/:id/matches: sin corrida activa devuelve página vacía. */
  async listForReconciliation(businessId: string, reconciliationId: string, q: ListMatchesQuery) {
    const rec = await reconciliationsRepo.findById(businessId, reconciliationId);
    if (!rec) throw Errors.notFound('Conciliación no encontrada');
    if (!rec.activeRunId) return { items: [], nextCursor: null };
    const after = q.cursor ? decodeCursor(q.cursor, matchCursor) : undefined;
    const rows = await matchesRepo.list(businessId, rec.activeRunId, q, after);
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > q.limit && last ? encodeCursor({ s: last.score, i: last._id.toString() }) : null;
    return { items: page.map(toListItem), nextCursor };
  },

  /** GET /matches/:id: solo matches de la corrida activa de su conciliación. */
  async get(businessId: string, id: string) {
    const m = await matchesRepo.findById(businessId, id);
    const rec = m ? await reconciliationsRepo.findById(businessId, m.reconciliationId.toString()) : null;
    if (!m || !rec?.activeRunId || !rec.activeRunId.equals(m.runId)) throw Errors.notFound('Match no encontrado');
    const txs = await transactionsRepo.findByIds(businessId, [...m.bankTxIds, ...m.salesTxIds]);
    const byId = new Map(txs.map((t) => [t._id.toString(), t]));
    const pick = (list: Types.ObjectId[]) => list.flatMap((x) => {
      const t = byId.get(x.toString());
      return t ? [toPublicTx(t)] : [];
    });
    return {
      ...toListItem(m),
      reconciliationId: m.reconciliationId.toString(),
      expectedCents: m.expectedCents,
      currency: m.currency,
      interchangeable: m.interchangeable ?? false,
      alternatives: m.alternatives ?? 0,
      reviewedAt: m.reviewedAt ?? null,
      breakdown: m.breakdown as unknown,
      bank: pick(m.bankTxIds),
      sales: pick(m.salesTxIds),
    };
  },
};

export type MatchesService = typeof matchesService;
