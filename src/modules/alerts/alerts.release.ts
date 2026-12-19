import mongoose, { type ClientSession, type Types } from 'mongoose';
import { leftoverAlerts } from '../../engine/alerts.js';
import { EngineContext } from '../../engine/context.js';
import type { EngineSettings } from '../../engine/settings.js';
import { periodDayRange } from '../../lib/normalize/dates.js';
import { PROJECTION, toEngineTx, type TxRow } from '../../workers/match/load.js';
import { alertDocOf } from '../../workers/match/write.js';
import type { MatchDoc } from '../matches/matches.model.js';
import { PeriodModel } from '../periods/periods.model.js';
import { RunModel } from '../reconciliations/reconciliations.model.js';
import { settingsRepo } from '../settings/settings.repo.js';
import { engineSettingsSchema } from '../settings/settings.schemas.js';
import { TransactionModel } from '../transactions/transactions.model.js';
import { AlertModel, CARRY_ALERT_TYPES } from './alerts.model.js';
import { alertsRepo } from './alerts.repo.js';

/**
 * Un match deja de estar activo: sus transacciones vuelven a ser pendientes. Reabre las alertas
 * que ya tenían y crea las que faltan con la misma regla del motor (`leftoverAlerts`): un match
 * automático o sugerido nunca tuvo alerta de pendiente, y sin ella el cierre no las arrastraría.
 * Va en la transacción de la revisión, después de rechazar el match.
 */
export async function releaseAlerts(
  m: Pick<MatchDoc, '_id' | 'businessId' | 'reconciliationId' | 'runId' | 'periodId' | 'bankTxIds' | 'salesTxIds'>,
  session: ClientSession,
): Promise<void> {
  const { businessId, reconciliationId, runId, periodId } = m;
  const txIds = [...m.bankTxIds, ...m.salesTxIds];
  await alertsRepo.resolveForMatch(businessId.toString(), runId, m._id, session);
  await alertsRepo.reopenForTxs(businessId.toString(), runId, txIds, session);

  // Con alerta de pendiente en cualquier estado (también `dismissed`) no se crea otra.
  const covered = new Set(await carryTxIds(businessId, runId, txIds, session));
  const missing = txIds.filter((id) => !covered.has(id.toString()));
  if (missing.length === 0) return;

  const rows = await TransactionModel.find({ businessId, periodId, _id: mongoose.trusted({ $in: missing }) }, PROJECTION)
    .session(session)
    .lean<TxRow[]>()
    .exec();
  // Los duplicados ya tienen su alerta `duplicado` y el motor no los cuenta como pendientes.
  const txs = rows.filter((r) => !r.dup?.inFile && !r.dup?.ofTxId);
  if (txs.length === 0) return;

  const run = await RunModel.findOne({ _id: runId, businessId }).session(session).lean().exec();
  const period = await PeriodModel.findOne({ _id: periodId, businessId }).session(session).lean().exec();
  if (!run || !period) return;
  const snapshot = engineSettingsSchema.safeParse(run.settingsSnapshot);
  const settings = snapshot.success ? (snapshot.data as EngineSettings) : await settingsRepo.getEngineSettings(businessId);
  const side = (source: TxRow['source']) => txs.filter((t) => t.source === source).map(toEngineTx);
  const alerts = leftoverAlerts(
    new EngineContext({ bank: side('bank'), sales: side('sales'), settings, period: periodDayRange(period.key), aliases: [], decisions: [] }),
  );
  if (alerts.length === 0) return;
  await AlertModel.insertMany(
    alerts.map((a) => alertDocOf({ businessId, reconciliationId, runId, periodId }, a, 'open')),
    { session },
  );
}

async function carryTxIds(businessId: Types.ObjectId, runId: Types.ObjectId, txIds: Types.ObjectId[], session: ClientSession): Promise<string[]> {
  const docs = await AlertModel.find(
    { businessId, runId, type: mongoose.trusted({ $in: [...CARRY_ALERT_TYPES] }), txIds: mongoose.trusted({ $in: txIds }) },
    { txIds: 1 },
  )
    .session(session)
    .lean<{ txIds: Types.ObjectId[] }[]>()
    .exec();
  return docs.flatMap((d) => d.txIds.map(String));
}
