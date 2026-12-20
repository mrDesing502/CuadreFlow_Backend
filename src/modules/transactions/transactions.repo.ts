import mongoose, { type QueryFilter, type Types } from 'mongoose';
import { TransactionModel, type TransactionDoc } from './transactions.model.js';
import { toBuffer } from '../../lib/db/mongo.js';

/** Documento listo para insertar sin hidratar (lean): tipos finales ya calculados. */
export interface NewTransaction {
  businessId: Types.ObjectId;
  periodId: Types.ObjectId;
  importId: Types.ObjectId;
  source: 'bank' | 'sales';
  rowNo: number;
  date: Date;
  day: number;
  amountCents: number;
  currency: 'GTQ' | 'USD';
  refRaw?: string;
  refText: string;
  refNums: string[];
  refSig: string;
  description?: string;
  counterparty?: string;
  channel: string;
  processor?: string;
  contentHash: Buffer;
  rowHash: Buffer;
  dup?: { inFile: boolean; ofTxId?: Types.ObjectId };
  outOfPeriod?: boolean;
  carriedFromTxId?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

interface BulkErrorLike {
  code?: number;
  writeErrors?: { code?: number; err?: { code?: number } }[] | { code?: number; err?: { code?: number } };
}

const isDupKeyOnly = (err: unknown): boolean => {
  const e = err as BulkErrorLike;
  const list = Array.isArray(e.writeErrors) ? e.writeErrors : e.writeErrors ? [e.writeErrors] : [];
  if (list.length === 0) return e.code === 11000;
  return list.every((w) => (w.code ?? w.err?.code) === 11000);
};

export const transactionsRepo = {
  /** Transacciones del negocio por ID (lectura; sin hashes). */
  findByIds(businessId: string, ids: Types.ObjectId[]) {
    return TransactionModel.find({ businessId: new mongoose.Types.ObjectId(businessId), _id: mongoose.trusted({ $in: ids }) })
      .select('-contentHash -rowHash -refNums -refSig -refText -counterparty')
      .lean<TransactionDoc[]>()
      .exec();
  },

  /**
   * Inserción por lote, `ordered:false` + `lean` (02 §3.1). Los E11000 (fila ya insertada en un
   * intento previo) cuentan como éxito idempotente; cualquier otro error hace fallar el job.
   */
  async insertBatch(docs: NewTransaction[]): Promise<void> {
    if (docs.length === 0) return;
    try {
      await TransactionModel.insertMany(docs, { ordered: false, lean: true });
    } catch (err) {
      if (!isDupKeyOnly(err)) throw err;
    }
  },

  /** Duplicados entre imports: 1 consulta por lote (índice businessId+source+contentHash). */
  async findCrossImport(
    businessId: Types.ObjectId,
    source: 'bank' | 'sales',
    importId: Types.ObjectId,
    hashes: Buffer[],
  ): Promise<Map<string, Types.ObjectId>> {
    const out = new Map<string, Types.ObjectId>();
    if (hashes.length === 0) return out;
    const found = await TransactionModel.find(
      {
        businessId,
        source,
        // Operadores construidos por el servidor (no vienen del cliente): se marcan como confiables.
        contentHash: mongoose.trusted({ $in: hashes }),
        importId: mongoose.trusted({ $ne: importId }),
      },
      { contentHash: 1 },
    )
      .lean<{ _id: Types.ObjectId; contentHash: unknown }[]>()
      .exec();
    for (const t of found) {
      const buf = toBuffer(t.contentHash);
      if (!buf) continue;
      const key = buf.toString('hex');
      if (!out.has(key)) out.set(key, t._id);
    }
    return out;
  },

  /**
   * Libres de un lado: de los imports de la corrida y fuera de `occupied`. Orden (day, _id) con
   * `after` = último (d, i). `q` es subcadena sin distinguir mayúsculas (regex escapada) y,
   * si es un monto, también el monto exacto en valor absoluto.
   */
  listFree(
    p: { businessId: string; periodId: Types.ObjectId; importIds: Types.ObjectId[]; source: 'bank' | 'sales'; occupied: Types.ObjectId[]; q?: string; amountCents?: number | null; limit: number },
    after?: { d: number; i: string },
  ) {
    const and: QueryFilter<TransactionDoc>[] = [];
    if (p.occupied.length) and.push({ _id: mongoose.trusted({ $nin: p.occupied }) });
    if (p.q) {
      const re = new RegExp(p.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const or: QueryFilter<TransactionDoc>[] = [{ refRaw: re }, { description: re }];
      if (p.amountCents != null) or.push({ amountCents: mongoose.trusted({ $in: [p.amountCents, -p.amountCents] }) });
      and.push({ $or: or });
    }
    if (after) {
      and.push({
        $or: [
          { day: mongoose.trusted({ $gt: after.d }) },
          { day: after.d, _id: mongoose.trusted({ $gt: new mongoose.Types.ObjectId(after.i) }) },
        ],
      });
    }
    const filter: QueryFilter<TransactionDoc> = {
      businessId: new mongoose.Types.ObjectId(p.businessId),
      periodId: p.periodId,
      source: p.source,
      importId: mongoose.trusted({ $in: p.importIds }),
    };
    if (and.length) filter.$and = and;
    return TransactionModel.find(filter)
      .select('-contentHash -rowHash -refNums -refSig -refText -counterparty')
      .sort({ day: 1, _id: 1 })
      .limit(p.limit + 1)
      .lean<TransactionDoc[]>()
      .exec();
  },

  async deleteByImport(importId: Types.ObjectId): Promise<number> {
    const r = await TransactionModel.deleteMany({ importId }).exec();
    return r.deletedCount;
  },

  countByImport(importId: Types.ObjectId) {
    return TransactionModel.countDocuments({ importId }).exec();
  },
};
