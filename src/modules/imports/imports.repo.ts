import mongoose, { Types } from 'mongoose';
import { ImportModel, type ImportDoc, type ImportStatus } from './imports.model.js';

const FAILED_TTL_MS = 7 * 86_400_000;

export interface ImportStats {
  rows: number;
  inserted: number;
  dupInFile: number;
  dupCrossImport: number;
  outOfPeriod: number;
  rejected: number;
}

export interface ImportResult {
  stats: ImportStats;
  errorsSample: { row: number; code: string; message: string }[];
  dateRange: { minDay: number; maxDay: number };
  currencies: string[];
  durationMs: number;
  peakRssMb: number;
}

export const importsRepo = {
  async create(data: Partial<ImportDoc>): Promise<ImportDoc> {
    const doc = await ImportModel.create(data);
    return doc.toObject() as ImportDoc;
  },
  findById(businessId: string, id: string) {
    return ImportModel.findOne({ _id: id, businessId: new Types.ObjectId(businessId) }).lean<ImportDoc>().exec();
  },
  /** Solo para workers: el ID viene del job, y todo lo demás se acota con el businessId del import. */
  findByIdUnscoped(id: string | Types.ObjectId) {
    return ImportModel.findById(id).lean<ImportDoc>().exec();
  },
  findActiveByHash(businessId: Types.ObjectId, fileHash: Buffer) {
    return ImportModel.findOne({
      businessId,
      fileHash,
      kind: 'file',
      status: mongoose.trusted({ $in: ['queued', 'processing', 'done'] }),
    })
      .lean<ImportDoc>()
      .exec();
  },
  /** Transición condicionada queued|processing → processing (un reintento reanuda). */
  async markProcessing(id: Types.ObjectId): Promise<boolean> {
    const r = await ImportModel.updateOne(
      { _id: id, status: mongoose.trusted({ $in: ['queued', 'processing'] }) },
      { $set: { status: 'processing' } },
    ).exec();
    return r.matchedCount === 1;
  },
  saveProgress(id: Types.ObjectId, stats: ImportStats) {
    return ImportModel.updateOne({ _id: id, status: 'processing' }, { $set: { stats } }).exec();
  },
  async markDone(
    id: Types.ObjectId,
    data: ImportResult,
  ): Promise<boolean> {
    const r = await ImportModel.updateOne(
      { _id: id, status: 'processing' },
      { $set: { ...data, status: 'done', finishedAt: new Date() } },
    ).exec();
    return r.matchedCount === 1;
  },
  /** Fallido: TTL de 7 días (02 §5.1). Las transacciones parciales se borran aparte. */
  async markFailed(
    id: Types.ObjectId,
    reason: string,
    extra: Partial<Pick<ImportResult, 'durationMs' | 'peakRssMb'>> = {},
  ): Promise<void> {
    await ImportModel.updateOne(
      { _id: id, status: mongoose.trusted({ $ne: 'done' }) },
      {
        $set: {
          ...extra,
          status: 'failed' satisfies ImportStatus,
          failedReason: reason.slice(0, 300),
          finishedAt: new Date(),
          expiresAt: new Date(Date.now() + FAILED_TTL_MS),
        },
      },
    ).exec();
  },
  markCleaned(id: Types.ObjectId) {
    return ImportModel.updateOne({ _id: id }, { $set: { cleanedAt: new Date() } }).exec();
  },
  /** Imports en curso sin actividad desde `before` (para el reconciliador de `maintenance`). */
  findInFlightBefore(before: Date, limit = 100) {
    return ImportModel.find({
      status: mongoose.trusted({ $in: ['queued', 'processing'] }),
      updatedAt: mongoose.trusted({ $lt: before }),
    })
      .limit(limit)
      .lean<ImportDoc[]>()
      .exec();
  },
  findFailedNotCleaned(limit = 100) {
    return ImportModel.find({ status: 'failed', cleanedAt: null }).limit(limit).lean<ImportDoc[]>().exec();
  },
  /** Imports del período (para la foto fija de una conciliación, F3). */
  listByPeriod(businessId: Types.ObjectId, periodId: Types.ObjectId) {
    return ImportModel.find({ businessId, periodId }, { _id: 1, source: 1, status: 1, kind: 1 })
      .sort({ createdAt: 1 })
      .lean<Pick<ImportDoc, '_id' | 'source' | 'status' | 'kind'>[]>()
      .exec();
  },
  isFileInUse(storedName: string) {
    return ImportModel.exists({ storedName, status: mongoose.trusted({ $in: ['queued', 'processing'] }) }).exec();
  },
};
