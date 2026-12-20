import mongoose, { Types, type QueryFilter } from 'mongoose';
import { MatchModel, type MatchDoc } from './matches.model.js';
import type { ListMatchesQuery } from './matches.schemas.js';

export const matchesRepo = {
  /** Página de una corrida; usa el índice {businessId, runId, status, score, _id}. */
  async list(
    businessId: string,
    runId: Types.ObjectId,
    q: Pick<ListMatchesQuery, 'status' | 'pass' | 'minScore' | 'maxScore' | 'sort' | 'limit'>,
    after?: { s: number; i: string },
  ): Promise<MatchDoc[]> {
    const desc = q.sort === '-score';
    const filter: QueryFilter<MatchDoc> = { businessId: new Types.ObjectId(businessId), runId };
    if (q.status) filter.status = q.status;
    if (q.pass) filter.pass = q.pass;
    const and: QueryFilter<MatchDoc>[] = [];
    if (q.minScore !== undefined || q.maxScore !== undefined) {
      const range: Record<string, number> = {};
      if (q.minScore !== undefined) range.$gte = q.minScore;
      if (q.maxScore !== undefined) range.$lte = q.maxScore;
      and.push({ score: mongoose.trusted(range) });
    }
    if (after) {
      const op = desc ? '$lt' : '$gt';
      const id = new Types.ObjectId(after.i);
      and.push({
        $or: [{ score: mongoose.trusted({ [op]: after.s }) }, { score: after.s, _id: mongoose.trusted({ [op]: id }) }],
      });
    }
    if (and.length) filter.$and = and;
    const dir = desc ? -1 : 1;
    return MatchModel.find(filter)
      .select('-breakdown -pairKey')
      .sort({ score: dir, _id: dir })
      .limit(q.limit + 1)
      .lean<MatchDoc[]>()
      .exec();
  },

  findById(businessId: string, id: string) {
    return MatchModel.findOne({ _id: id, businessId: new Types.ObjectId(businessId) }).lean<MatchDoc>().exec();
  },

  /** IDs de un lado ocupados por matches activos de la corrida (solo proyección; índice parcial). */
  async activeTxIds(businessId: string, runId: Types.ObjectId, source: 'bank' | 'sales'): Promise<Types.ObjectId[]> {
    const field = source === 'bank' ? 'bankTxIds' : 'salesTxIds';
    const rows = await MatchModel.find({ businessId: new Types.ObjectId(businessId), runId, active: true })
      .select(field)
      .lean<Pick<MatchDoc, 'bankTxIds' | 'salesTxIds'>[]>()
      .exec();
    return rows.flatMap((r) => r[field]);
  },
};
