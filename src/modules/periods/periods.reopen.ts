import mongoose, { Types } from 'mongoose';
import { Errors } from '../../lib/http/errors.js';
import { ImportModel } from '../imports/imports.model.js';
import { ReconciliationModel, RunModel } from '../reconciliations/reconciliations.model.js';
import { TransactionModel } from '../transactions/transactions.model.js';
import { nextPeriodKey } from './periods.close.js';
import { PeriodModel, type PeriodDoc } from './periods.model.js';
import type { ReopenPeriodBody } from './periods.schemas.js';

/**
 * Reapertura (02 §4.3), todo en una transacción de Mongo: el período vuelve a `open` y se deshace
 * el arrastre en el siguiente (imports `carryover` de este período + sus transacciones, `carriedIn`).
 * La conciliación del siguiente queda `stale` (requiere rerun). Sus matches/alertas activos se
 * dejan tal cual: el rerun crea una corrida nueva y la publicación reemplaza a la anterior; mientras
 * tanto la API avisa con `stale`. Un match puede apuntar a una tx borrada hasta ese rerun.
 */
export async function reopenPeriod(actor: { businessId: string; userId: string }, id: string, body: ReopenPeriodBody): Promise<PeriodDoc> {
  const businessId = new Types.ObjectId(actor.businessId);
  const current = await PeriodModel.findOne({ _id: id, businessId }).lean<PeriodDoc>().exec();
  if (!current) throw Errors.notFound('Período no encontrado');
  if (current.status !== 'closed') throw Errors.invalidState('Solo se puede reabrir un período cerrado');

  const out: { period: PeriodDoc | null } = { period: null };
  await mongoose.connection.transaction(async (session) => {
    const next = await PeriodModel.findOne({ businessId, key: nextPeriodKey(current.key) }).session(session).lean<PeriodDoc>().exec();
    if (next && next.status !== 'open') {
      throw Errors.invalidState(`El período siguiente (${next.key}) está ${next.status === 'closed' ? 'cerrado' : 'en cierre'}; reábrelo primero`);
    }
    if (next && (await RunModel.exists({ businessId, periodId: next._id, status: mongoose.trusted({ $in: ['queued', 'running'] }) }).session(session).exec())) {
      throw Errors.invalidState(`El período siguiente (${next.key}) tiene una conciliación en curso; espera a que termine`);
    }

    const now = new Date();
    const reopened = await PeriodModel.findOneAndUpdate(
      { _id: id, businessId, status: 'closed', version: body.version },
      {
        $set: { status: 'open', reopenedAt: now, reopenedBy: new Types.ObjectId(actor.userId), reopenReason: body.reason },
        $unset: { carryover: 1, closedAt: 1, closedBy: 1 },
        $inc: { version: 1, writeSeq: 1 },
      },
      { returnDocument: 'after', session },
    )
      .lean<PeriodDoc>()
      .exec();
    if (!reopened) throw Errors.conflict('El período cambió; recarga e inténtalo de nuevo');
    out.period = reopened;

    if (!next) return;
    const carryImports = await ImportModel.find({ businessId, periodId: next._id, kind: 'carryover', carriedFromPeriodId: current._id })
      .select('_id')
      .session(session)
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    const importIds = carryImports.map((i) => i._id);
    if (importIds.length > 0) {
      await TransactionModel.deleteMany({ businessId, periodId: next._id, importId: mongoose.trusted({ $in: importIds }) }).session(session).exec();
      await ImportModel.deleteMany({ businessId, _id: mongoose.trusted({ $in: importIds }) }).session(session).exec();
    }
    // writeSeq: corta los PATCH de matches en vuelo sobre el período siguiente.
    await PeriodModel.updateOne({ _id: next._id, businessId }, { $unset: { carriedIn: 1 }, $inc: { writeSeq: 1 } }).session(session).exec();
    await ReconciliationModel.updateOne(
      { businessId, periodId: next._id },
      { $set: { stale: true, staleReason: `Se reabrió el período ${current.key}: el arrastre se recalculará al cerrarlo de nuevo` }, $inc: { version: 1 } },
    )
      .session(session)
      .exec();
  });
  if (!out.period) throw new Error('reapertura sin resultado');
  return out.period;
}
