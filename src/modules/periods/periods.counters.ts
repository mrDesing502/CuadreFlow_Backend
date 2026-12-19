import mongoose, { Types } from 'mongoose';
import { AlertModel } from '../alerts/alerts.model.js';
import { ImportModel } from '../imports/imports.model.js';
import { MatchModel } from '../matches/matches.model.js';
import { ReconciliationModel, RunModel } from '../reconciliations/reconciliations.model.js';

type Counted = { _id: unknown; n: number };
const toMap = (rows: Counted[]) => Object.fromEntries(rows.map((r) => [String(r._id), r.n]));

/** Contadores de un período (02 §4.1). Todo `$match` empieza por `businessId`. */
export async function periodCounters(businessId: string, periodId: Types.ObjectId) {
  const biz = new Types.ObjectId(businessId);
  const [impRows, rec] = await Promise.all([
    ImportModel.aggregate<{ _id: { source: string; status: string }; n: number }>([
      { $match: { businessId: biz, periodId } },
      { $group: { _id: { source: '$source', status: '$status' }, n: { $sum: 1 } } },
    ]),
    ReconciliationModel.findOne({ businessId: biz, periodId }).lean().exec(),
  ]);
  const imports: Record<string, Record<string, number>> = {};
  for (const r of impRows) (imports[r._id.source] ??= {})[r._id.status] = r.n;

  if (!rec) return { imports, reconciliation: null, alerts: {}, alertsBySeverity: {}, reconciledCents: {}, matches: {} };

  const runId = rec.activeRunId;
  const [activeRun, inProgress, alertRows, severityRows, matchRows, reconciledRows] = await Promise.all([
    runId ? RunModel.findOne({ businessId: biz, _id: runId }).lean().exec() : null,
    RunModel.exists({ businessId: biz, reconciliationId: rec._id, status: mongoose.trusted({ $in: ['queued', 'running'] }) }),
    runId
      ? AlertModel.aggregate<Counted>([
          { $match: { businessId: biz, runId, status: 'open' } },
          { $group: { _id: '$type', n: { $sum: 1 } } },
        ])
      : [],
    runId
      ? AlertModel.aggregate<Counted>([
          { $match: { businessId: biz, runId, status: 'open' } },
          { $group: { _id: '$severity', n: { $sum: 1 } } },
        ])
      : [],
    runId
      ? MatchModel.aggregate<Counted>([
          { $match: { businessId: biz, runId } },
          { $group: { _id: '$status', n: { $sum: 1 } } },
        ])
      : [],
    runId
      ? MatchModel.aggregate<Counted>([
          { $match: { businessId: biz, runId, status: { $in: ['auto', 'confirmed'] } } },
          { $group: { _id: '$currency', n: { $sum: '$bankAmountCents' } } },
        ])
      : [],
  ]);

  return {
    imports,
    reconciliation: {
      id: rec._id.toString(),
      activeRunId: runId ? runId.toString() : null,
      activeRunStatus: activeRun?.status ?? null,
      runInProgress: Boolean(inProgress),
      stale: rec.stale ?? false,
      staleReason: rec.staleReason ?? null,
    },
    alerts: toMap(alertRows),
    alertsBySeverity: toMap(severityRows),
    reconciledCents: toMap(reconciledRows),
    matches: toMap(matchRows),
  };
}
