import mongoose, { Types } from 'mongoose';
import { AlertModel } from '../alerts/alerts.model.js';
import { MatchModel } from '../matches/matches.model.js';
import { PeriodModel } from '../periods/periods.model.js';
import { ReconciliationModel, RunModel, type ReconciliationDoc, type RunDoc } from './reconciliations.model.js';

/** Corridas reemplazadas o fallidas y sus hijos: se purgan por TTL a los 7 días (02 §5). */
export const RUN_TTL_MS = 7 * 86_400_000;

export const reconciliationsRepo = {
  /** Obtiene o crea la conciliación del período y reserva el siguiente `runNo` (atómico). */
  async nextRun(businessId: Types.ObjectId, periodId: Types.ObjectId): Promise<{ rec: ReconciliationDoc; runNo: number }> {
    const rec = await ReconciliationModel.findOneAndUpdate(
      { businessId, periodId },
      { $inc: { lastRunNo: 1 }, $setOnInsert: { activeRunId: null, version: 1 } },
      { upsert: true, returnDocument: 'after' },
    )
      .lean<ReconciliationDoc>()
      .exec();
    if (!rec) throw new Error('no se pudo crear la conciliación');
    return { rec, runNo: rec.lastRunNo };
  },

  findByPeriod(businessId: Types.ObjectId, periodId: Types.ObjectId) {
    return ReconciliationModel.findOne({ businessId, periodId }).lean<ReconciliationDoc>().exec();
  },
  async hasRunInProgress(businessId: Types.ObjectId, periodId: Types.ObjectId): Promise<boolean> {
    return !!(await RunModel.exists({ businessId, periodId, status: mongoose.trusted({ $in: ['queued', 'running'] }) }).exec());
  },

  findById(businessId: string, id: string) {
    return ReconciliationModel.findOne({ _id: id, businessId: new Types.ObjectId(businessId) }).lean<ReconciliationDoc>().exec();
  },
  findByIdUnscoped(id: Types.ObjectId | string) {
    return ReconciliationModel.findById(id).lean<ReconciliationDoc>().exec();
  },

  async createRun(data: Partial<RunDoc>): Promise<RunDoc> {
    const doc = await RunModel.create(data);
    return doc.toObject() as RunDoc;
  },
  findRun(businessId: string, runId: string) {
    return RunModel.findOne({ _id: runId, businessId: new Types.ObjectId(businessId) }).lean<RunDoc>().exec();
  },
  /** Solo para el worker: el ID viene del job; todo lo demás se acota con el businessId de la corrida. */
  findRunUnscoped(runId: Types.ObjectId | string) {
    return RunModel.findById(runId).lean<RunDoc>().exec();
  },
  latestRun(businessId: Types.ObjectId, reconciliationId: Types.ObjectId) {
    return RunModel.findOne({ businessId, reconciliationId }).sort({ runNo: -1 }).lean<RunDoc>().exec();
  },

  /** queued|running → running (un reintento reanuda). */
  async markRunning(runId: Types.ObjectId): Promise<boolean> {
    const r = await RunModel.updateOne(
      { _id: runId, status: mongoose.trusted({ $in: ['queued', 'running'] }) },
      { $set: { status: 'running', startedAt: new Date() } },
    ).exec();
    return r.matchedCount === 1;
  },

  saveProgress(runId: Types.ObjectId, stats: Record<string, unknown>) {
    return RunModel.updateOne({ _id: runId, status: 'running' }, { $set: { stats } }).exec();
  },

  /** Para `maintenance`: corridas en curso sin cambios desde `before` (de cualquier negocio). */
  findRunsInFlightBefore(before: Date, limit = 500) {
    return RunModel.find({ status: mongoose.trusted({ $in: ['queued', 'running'] }), updatedAt: mongoose.trusted({ $lt: before }) })
      .limit(limit)
      .lean<RunDoc[]>()
      .exec();
  },

  /** false si la corrida ya no estaba en curso: entonces no se toca nada (puede haberse publicado). */
  async markFailed(run: Pick<RunDoc, '_id' | 'businessId'>, reason: string): Promise<boolean> {
    const expiresAt = new Date(Date.now() + RUN_TTL_MS);
    const r = await RunModel.updateOne(
      { _id: run._id, status: mongoose.trusted({ $in: ['queued', 'running'] }) },
      { $set: { status: 'failed', failedReason: reason.slice(0, 300), finishedAt: new Date(), expiresAt } },
    ).exec();
    if (r.matchedCount !== 1) return false;
    await expireChildren(run.businessId, run._id, expiresAt);
    return true;
  },

  /** Borra lo que un intento previo de esta misma corrida dejó a medias (01 §2.2). */
  async clearRunChildren(businessId: Types.ObjectId, runId: Types.ObjectId): Promise<void> {
    await Promise.all([MatchModel.deleteMany({ businessId, runId }).exec(), AlertModel.deleteMany({ businessId, runId }).exec()]);
  },

  /**
   * Publicación atómica (02 §4.4): la corrida pasa a `done` y la conciliación apunta a ella; la
   * anterior pasa a `superseded` con TTL. Si el período ya no está abierto, la corrida queda
   * `superseded` sin publicarse.
   */
  async publish(run: RunDoc, stats: Record<string, unknown>): Promise<'published' | 'superseded'> {
    // Objeto mutable: el callback de la transacción puede reintentarse y asigna estos valores.
    const st: { outcome: 'published' | 'superseded'; previous: Types.ObjectId | null } = { outcome: 'published', previous: null };
    await mongoose.connection.transaction(async (session) => {
      const period = await PeriodModel.findOne({ _id: run.periodId, businessId: run.businessId }).session(session).lean().exec();
      const now = new Date();
      if (period?.status !== 'open') {
        st.outcome = 'superseded';
        await RunModel.updateOne(
          { _id: run._id, status: 'running' },
          { $set: { status: 'superseded', stats, finishedAt: now, expiresAt: new Date(Date.now() + RUN_TTL_MS) } },
        )
          .session(session)
          .exec();
        return;
      }
      const rec = await ReconciliationModel.findOne({ _id: run.reconciliationId, businessId: run.businessId }).session(session).lean<ReconciliationDoc>().exec();
      const previous = rec?.activeRunId && !rec.activeRunId.equals(run._id) ? rec.activeRunId : null;
      st.previous = previous;
      const done = await RunModel.updateOne({ _id: run._id, status: 'running' }, { $set: { status: 'done', stats, finishedAt: now } })
        .session(session)
        .exec();
      if (done.matchedCount !== 1) throw new Error('la corrida ya no está en curso');
      await ReconciliationModel.updateOne({ _id: run.reconciliationId }, { $set: { activeRunId: run._id, stale: false }, $unset: { staleReason: 1 }, $inc: { version: 1 } })
        .session(session)
        .exec();
      if (previous) {
        await RunModel.updateOne({ _id: previous }, { $set: { status: 'superseded', expiresAt: new Date(Date.now() + RUN_TTL_MS) } })
          .session(session)
          .exec();
      }
    });
    const expiresAt = new Date(Date.now() + RUN_TTL_MS);
    if (st.outcome === 'superseded') await expireChildren(run.businessId, run._id, expiresAt);
    else if (st.previous) await expireChildren(run.businessId, st.previous, expiresAt);
    return st.outcome;
  },
};

/** Los hijos de una corrida reemplazada o fallida caducan con ella (TTL, sin bloquear). */
async function expireChildren(businessId: Types.ObjectId, runId: Types.ObjectId, expiresAt: Date): Promise<void> {
  await Promise.all([
    MatchModel.updateMany({ businessId, runId }, { $set: { expiresAt } }).exec(),
    AlertModel.updateMany({ businessId, runId }, { $set: { expiresAt } }).exec(),
  ]);
}
