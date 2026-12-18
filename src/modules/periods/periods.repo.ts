import mongoose, { Types, type QueryFilter } from 'mongoose';
import { PeriodModel, type PeriodDoc } from './periods.model.js';

/** Medianoche de Guatemala (UTC-6, sin horario de verano) del día 1 del mes. */
const gtMonthStart = (y: number, m: number) => new Date(Date.UTC(y, m - 1, 1, 6));

export const periodsRepo = {
  findById(businessId: string, id: string) {
    return PeriodModel.findOne({ _id: id, businessId: new Types.ObjectId(businessId) }).lean<PeriodDoc>().exec();
  },
  findByIdUnscoped(id: Types.ObjectId) {
    return PeriodModel.findById(id).lean<PeriodDoc>().exec();
  },
  /** Página por `key` desc (índice {businessId,status,key:-1} o {businessId,key}). */
  list(businessId: string, q: { status?: string; before?: string; limit: number }) {
    const filter: QueryFilter<PeriodDoc> = { businessId: new Types.ObjectId(businessId) };
    if (q.status) filter.status = q.status as PeriodDoc['status'];
    if (q.before) filter.key = mongoose.trusted({ $lt: q.before });
    return PeriodModel.find(filter).sort({ key: -1 }).limit(q.limit).lean<PeriodDoc[]>().exec();
  },
  /** Crea abierto si no existe. `created=false` si ya existía (atómico, upsert + índice único). */
  async createIfAbsent(businessId: string, key: string): Promise<{ doc: PeriodDoc; created: boolean }> {
    const [y, m] = key.split('-').map(Number) as [number, number];
    const res = (await PeriodModel.findOneAndUpdate(
      { businessId: new Types.ObjectId(businessId), key },
      { $setOnInsert: { startsAt: gtMonthStart(y, m), endsAt: gtMonthStart(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1), status: 'open', writeSeq: 0, version: 1 } },
      { upsert: true, returnDocument: 'after', includeResultMetadata: true },
    )
      .lean()
      .exec()) as unknown as { value: PeriodDoc | null; lastErrorObject?: { updatedExisting?: boolean } };
    if (!res.value) throw new Error('no se pudo crear el período');
    return { doc: res.value, created: res.lastErrorObject?.updatedExisting === false };
  },
  /** Obtiene o crea (abierto) el período "YYYY-MM" del negocio. Atómico (upsert + índice único). */
  async ensureByKey(businessId: string, key: string): Promise<PeriodDoc> {
    const [y, m] = key.split('-').map(Number) as [number, number];
    const doc = await PeriodModel.findOneAndUpdate(
      { businessId: new Types.ObjectId(businessId), key },
      { $setOnInsert: { startsAt: gtMonthStart(y, m), endsAt: gtMonthStart(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1), status: 'open', writeSeq: 0, version: 1 } },
      { upsert: true, returnDocument: 'after' },
    )
      .lean<PeriodDoc>()
      .exec();
    if (!doc) throw new Error('no se pudo crear el período');
    return doc;
  },
  /** Fence del cierre (02 §4.3): open→closing solo si la versión coincide. null = versión vieja o ya no abierto. */
  fenceClose(businessId: string, id: string, version: number, userId: string) {
    return PeriodModel.findOneAndUpdate(
      { _id: id, businessId: new Types.ObjectId(businessId), status: 'open', version },
      { $set: { status: 'closing', closedBy: new Types.ObjectId(userId) }, $inc: { version: 1, writeSeq: 1 } },
      { returnDocument: 'after' },
    )
      .lean<PeriodDoc>()
      .exec();
  },
  /** Períodos atascados en `closing` (barrido de maintenance). */
  findClosingBefore(before: Date, limit = 100) {
    return PeriodModel.find({ status: 'closing', updatedAt: mongoose.trusted({ $lt: before }) })
      .limit(limit)
      .lean<(PeriodDoc & { updatedAt: Date })[]>()
      .exec();
  },
  /** Fin del cierre: closing→closed (idempotente: solo si sigue en `closing`). */
  completeClose(id: Types.ObjectId, carryover: { toPeriodId: Types.ObjectId; importIds: Types.ObjectId[]; count: number }) {
    return PeriodModel.updateOne(
      { _id: id, status: 'closing' },
      { $set: { status: 'closed', closedAt: new Date(), carryover } },
    ).exec();
  },
  /** Negocios con períodos candidatos a purga (`closed` o ya en `purging`). */
  purgeBusinessIds() {
    return PeriodModel.distinct('businessId', { status: mongoose.trusted({ $in: ['closed', 'purging'] }) }).exec() as Promise<Types.ObjectId[]>;
  },
  /** `purging` (reanudar) o `closed` con `closedAt` anterior al corte. */
  findPurgeCandidates(businessId: Types.ObjectId, cutoff: Date) {
    return PeriodModel.find({
      businessId,
      $or: [{ status: 'purging' }, { status: 'closed', closedAt: mongoose.trusted({ $lt: cutoff }) }],
    })
      .sort({ key: 1 })
      .lean<PeriodDoc[]>()
      .exec();
  },
  /** Fence de la purga: closed→purging condicionado a `closed` y `version` (idempotente si ya está en `purging`). */
  async fencePurge(p: PeriodDoc): Promise<boolean> {
    if (p.status === 'purging') return true;
    const res = await PeriodModel.updateOne(
      { _id: p._id, status: 'closed', version: p.version },
      { $set: { status: 'purging' }, $inc: { version: 1, writeSeq: 1 } },
    ).exec();
    return res.modifiedCount === 1;
  },
  deleteById(id: Types.ObjectId) {
    return PeriodModel.deleteOne({ _id: id, status: 'purging' }).exec();
  },
  setCarriedIn(id: Types.ObjectId, carriedIn: { fromPeriodId: Types.ObjectId; importIds: Types.ObjectId[]; count: number }) {
    return PeriodModel.updateOne({ _id: id }, { $set: { carriedIn } }).exec();
  },
};
