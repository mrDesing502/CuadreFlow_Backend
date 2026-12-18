import { Types } from 'mongoose';
import { TemplateModel, type TemplateDoc } from './templates.model.js';

/** Plantillas visibles para un negocio: las suyas y las de sistema (businessId null). */
const visible = (businessId: string) => ({
  $or: [{ businessId: new Types.ObjectId(businessId) }, { businessId: null }],
});

export const templatesRepo = {
  listVisible(businessId: string, filter: { source?: string; fileType?: string } = {}) {
    const q: Record<string, unknown> = { ...visible(businessId) };
    if (filter.source) q.source = filter.source;
    if (filter.fileType) q.fileType = filter.fileType;
    return TemplateModel.find(q).sort({ scope: 1, name: 1 }).limit(200).lean<TemplateDoc[]>().exec();
  },
  findVisibleById(businessId: string, id: string) {
    return TemplateModel.findOne({ _id: id, ...visible(businessId) }).lean<TemplateDoc>().exec();
  },
  async create(data: Omit<Partial<TemplateDoc>, '_id'>): Promise<TemplateDoc> {
    const doc = await TemplateModel.create(data);
    return doc.toObject() as TemplateDoc;
  },
  /** Bloqueo optimista: solo actualiza si `version` coincide; incrementa la versión. */
  updateVersioned(businessId: string, id: string, version: number, set: Record<string, unknown>, unset: string[]) {
    const update: Record<string, unknown> = { $set: set, $inc: { version: 1 } };
    if (unset.length > 0) update.$unset = Object.fromEntries(unset.map((k) => [k, 1]));
    return TemplateModel.findOneAndUpdate(
      { _id: id, businessId: new Types.ObjectId(businessId), scope: 'business', version },
      update,
      { returnDocument: 'after', runValidators: true },
    )
      .lean<TemplateDoc>()
      .exec();
  },
  async deleteOwned(businessId: string, id: string): Promise<boolean> {
    const r = await TemplateModel.deleteOne({ _id: id, businessId: new Types.ObjectId(businessId), scope: 'business' }).exec();
    return r.deletedCount === 1;
  },
  upsertSystem(name: string, def: Record<string, unknown>) {
    return TemplateModel.updateOne(
      { businessId: null, name },
      { $set: { ...def, businessId: null, scope: 'system', name }, $setOnInsert: { version: 1 } },
      { upsert: true, runValidators: true },
    ).exec();
  },
};
