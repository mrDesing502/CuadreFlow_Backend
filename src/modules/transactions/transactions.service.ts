import { decodeCursor, encodeCursor } from '../../lib/http/cursor.js';
import { Errors } from '../../lib/http/errors.js';
import { matchesRepo } from '../matches/matches.repo.js';
import { reconciliationsRepo } from '../reconciliations/reconciliations.repo.js';
import { transactionsRepo } from './transactions.repo.js';
import { toPublicTx } from './transactions.public.js';
import { freeTxCursor, parseAmountQuery, type ListFreeTxQuery } from './transactions.schemas.js';

export const transactionsService = {
  /** GET /reconciliations/:id/transactions: libres = fuera de todo match activo de la corrida activa. */
  async listFree(businessId: string, reconciliationId: string, q: ListFreeTxQuery) {
    const rec = await reconciliationsRepo.findById(businessId, reconciliationId);
    if (!rec) throw Errors.notFound('Conciliación no encontrada');
    if (!rec.activeRunId) return { items: [], nextCursor: null };
    const run = await reconciliationsRepo.findRun(businessId, rec.activeRunId.toString());
    if (!run) return { items: [], nextCursor: null };
    const after = q.cursor ? decodeCursor(q.cursor, freeTxCursor) : undefined;
    const occupied = await matchesRepo.activeTxIds(businessId, run._id, q.source);
    const rows = await transactionsRepo.listFree(
      {
        businessId,
        periodId: rec.periodId,
        importIds: run.importIds,
        source: q.source,
        occupied,
        ...(q.q ? { q: q.q, amountCents: parseAmountQuery(q.q) } : {}),
        limit: q.limit,
      },
      after,
    );
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > q.limit && last ? encodeCursor({ d: last.day, i: last._id.toString() }) : null;
    return { items: page.map(toPublicTx), nextCursor };
  },
};
