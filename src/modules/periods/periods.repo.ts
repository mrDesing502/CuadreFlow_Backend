import { Types } from 'mongoose';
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
};
