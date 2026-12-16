import mongoose, { type ClientSession, Types } from 'mongoose';
import { AliasModel, type AliasDoc } from './aliases.model.js';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bid = (id: string | Types.ObjectId) => (typeof id === 'string' ? new Types.ObjectId(id) : id);

export const aliasesRepo = {
  async list(businessId: string, opts: { q?: string; limit: number; before?: Types.ObjectId }): Promise<AliasDoc[]> {
    const filter: Record<string, unknown> = { businessId: bid(businessId) };
    if (opts.q) {
      const rx = mongoose.trusted({ $regex: escapeRegex(opts.q) });
      filter.$or = [{ bankSig: rx }, { salesSig: rx }];
    }
    if (opts.before) filter._id = mongoose.trusted({ $lt: opts.before });
    return AliasModel.find(filter).sort({ _id: -1 }).limit(opts.limit).lean<AliasDoc[]>().exec();
  },

  async create(
    businessId: string,
    data: { bankSig: string; salesSig: string; createdBy?: string },
  ): Promise<AliasDoc> {
    const doc = await AliasModel.create({
      businessId: bid(businessId),
      bankSig: data.bankSig,
      salesSig: data.salesSig,
      hits: 1,
      rejects: 0,
      source: 'manual',
      ...(data.createdBy ? { createdBy: new Types.ObjectId(data.createdBy) } : {}),
    });
    return doc.toObject() as AliasDoc;
  },

  async deleteById(businessId: string, id: string): Promise<boolean> {
    const r = await AliasModel.deleteOne({ _id: new Types.ObjectId(id), businessId: bid(businessId) }).exec();
    return r.deletedCount > 0;
  },

  async upsertHit(
    businessId: string,
    bankSig: string,
    salesSig: string,
    matchId: string | Types.ObjectId | undefined,
    session?: ClientSession,
  ): Promise<void> {
    await AliasModel.updateOne(
      { businessId: bid(businessId), bankSig, salesSig },
      {
        $inc: { hits: 1 },
        $set: { lastUsedAt: new Date(), ...(matchId ? { fromMatchId: bid(matchId) } : {}) },
        $setOnInsert: { rejects: 0, source: 'learned' },
      },
      { upsert: true, ...(session ? { session } : {}) },
    ).exec();
  },

  async incRejects(businessId: string, bankSig: string, salesSig: string, session?: ClientSession): Promise<void> {
    await AliasModel.updateOne(
      { businessId: bid(businessId), bankSig, salesSig },
      { $inc: { rejects: 1 } },
      session ? { session } : {},
    ).exec();
  },
};
