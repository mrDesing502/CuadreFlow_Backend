import mongoose, { Types, type ClientSession, type QueryFilter } from 'mongoose';
import { AlertModel, CARRY_ALERT_TYPES, type AlertDoc } from './alerts.model.js';
import type { ListAlertsQuery } from './alerts.schemas.js';

const oid = (s: string) => new Types.ObjectId(s);

/** Alertas pendientes de la corrida que incluyen alguna de las transacciones, en el estado dado. */
function carryFilter(businessId: string, runId: Types.ObjectId, txIds: Types.ObjectId[], status: 'open' | 'resolved'): QueryFilter<AlertDoc> {
  return {
    businessId: oid(businessId),
    runId,
    status,
    type: mongoose.trusted({ $in: [...CARRY_ALERT_TYPES] }),
    txIds: mongoose.trusted({ $in: txIds }),
  };
}

export const alertsRepo = {
  /** Página de alertas abiertas; usa {businessId, runId, status, [type,] severityRank:-1, _id:-1}. */
  list(businessId: string, runId: Types.ObjectId, q: Pick<ListAlertsQuery, 'type' | 'severity' | 'limit'>, after?: { r: number; i: string }) {
    const filter: QueryFilter<AlertDoc> = { businessId: oid(businessId), runId, status: 'open' };
    if (q.type) filter.type = q.type;
    if (q.severity) filter.severity = q.severity;
    if (after) {
      filter.$or = [
        { severityRank: mongoose.trusted({ $lt: after.r }) },
        { severityRank: after.r, _id: mongoose.trusted({ $lt: oid(after.i) }) },
      ];
    }
    return AlertModel.find(filter)
      .select('type severity severityRank amountCents currency day reason carried matchId txIds')
      .sort({ severityRank: -1, _id: -1 })
      .limit(q.limit + 1)
      .lean<AlertDoc[]>()
      .exec();
  },

  /** Emparejar a mano cierra el pendiente: abiertas → `resolved` (misma transacción de la revisión). */
  async resolveForTxs(businessId: string, runId: Types.ObjectId, txIds: Types.ObjectId[], session: ClientSession): Promise<void> {
    if (txIds.length === 0) return;
    await AlertModel.updateMany(carryFilter(businessId, runId, txIds, 'open'), {
      $set: { status: 'resolved', resolvedAt: new Date() },
      $inc: { version: 1 },
    }, { session }).exec();
  },

  /** Alertas ligadas a un match que se rechaza (`monto_alterado`...): dejan de aplicar, como en una corrida nueva. */
  async resolveForMatch(businessId: string, runId: Types.ObjectId, matchId: Types.ObjectId, session: ClientSession): Promise<void> {
    await AlertModel.updateMany(
      { businessId: oid(businessId), runId, status: 'open', matchId },
      { $set: { status: 'resolved', resolvedAt: new Date() }, $inc: { version: 1 } },
      { session },
    ).exec();
  },

  /** Rechazar/reemplazar un match devuelve el pendiente: `resolved` → `open`. No toca `dismissed`. */
  async reopenForTxs(businessId: string, runId: Types.ObjectId, txIds: Types.ObjectId[], session: ClientSession): Promise<void> {
    if (txIds.length === 0) return;
    await AlertModel.updateMany(carryFilter(businessId, runId, txIds, 'resolved'), {
      $set: { status: 'open' },
      $unset: { resolvedAt: 1 },
      $inc: { version: 1 },
    }, { session }).exec();
  },
};
