import type { Types } from 'mongoose';
import { decodeCursor, encodeCursor } from '../../lib/http/cursor.js';
import { Errors } from '../../lib/http/errors.js';
import { reconciliationsRepo } from '../reconciliations/reconciliations.repo.js';
import { transactionsRepo } from '../transactions/transactions.repo.js';
import { toPublicTx } from '../transactions/transactions.public.js';
import { alertsRepo } from './alerts.repo.js';
import { alertCursor, type ListAlertsQuery } from './alerts.schemas.js';

export const alertsService = {
  /** GET /reconciliations/:id/alerts: sin corrida activa devuelve página vacía. */
  async listForReconciliation(businessId: string, reconciliationId: string, q: ListAlertsQuery) {
    const rec = await reconciliationsRepo.findById(businessId, reconciliationId);
    if (!rec) throw Errors.notFound('Conciliación no encontrada');
    if (!rec.activeRunId) return { items: [], nextCursor: null };
    const after = q.cursor ? decodeCursor(q.cursor, alertCursor) : undefined;
    const rows = await alertsRepo.list(businessId, rec.activeRunId, q, after);
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > q.limit && last ? encodeCursor({ r: last.severityRank, i: last._id.toString() }) : null;

    // Una sola consulta para las transacciones de toda la página.
    const all: Types.ObjectId[] = page.flatMap((a) => a.txIds);
    const txs = all.length ? await transactionsRepo.findByIds(businessId, all) : [];
    const byId = new Map(txs.map((t) => [t._id.toString(), toPublicTx(t)]));
    const items = page.map((a) => ({
      id: a._id.toString(),
      type: a.type,
      severity: a.severity,
      amountCents: a.amountCents,
      currency: a.currency,
      day: a.day,
      reason: { code: a.reason.code ?? '', message: a.reason.message ?? '' },
      carried: a.carried ?? false,
      matchId: a.matchId ? a.matchId.toString() : null,
      transactions: a.txIds.flatMap((id) => {
        const t = byId.get(id.toString());
        return t ? [t] : [];
      }),
    }));
    return { items, nextCursor };
  },
};
