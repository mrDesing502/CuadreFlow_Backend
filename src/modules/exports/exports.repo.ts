import mongoose, { Types } from 'mongoose';
import { ExportModel, type ExportDoc } from './exports.model.js';

export const exportsRepo = {
  create(doc: Partial<ExportDoc>) {
    return ExportModel.create(doc);
  },
  findById(businessId: string, id: string) {
    return ExportModel.findOne({ _id: id, businessId: new Types.ObjectId(businessId) }).lean<ExportDoc>().exec();
  },
  /** Solo para el worker y `maintenance`: el ID viene del job o del nombre de archivo. */
  findByIdUnscoped(id: Types.ObjectId | string) {
    return ExportModel.findById(id).lean<ExportDoc>().exec();
  },
  markFailed(id: Types.ObjectId, reason: string) {
    return ExportModel.updateOne({ _id: id }, { $set: { status: 'failed', failedReason: reason } }).exec();
  },
  /** queued|processing → processing (condicionado); null si ya está en otro estado. */
  claim(id: Types.ObjectId) {
    return ExportModel.findOneAndUpdate(
      { _id: id, status: mongoose.trusted({ $in: ['queued', 'processing'] }) },
      { $set: { status: 'processing' }, $unset: { failedReason: 1 } },
      { returnDocument: 'after' },
    )
      .lean<ExportDoc>()
      .exec();
  },
  markDone(id: Types.ObjectId, sizeBytes: number, expiresAt: Date) {
    return ExportModel.updateOne(
      { _id: id, status: 'processing' },
      { $set: { status: 'done', sizeBytes, expiresAt }, $unset: { failedReason: 1 } },
    ).exec();
  },
  /** Fallo definitivo: solo desde queued|processing. */
  markFailedFinal(id: Types.ObjectId, reason: string) {
    return ExportModel.updateOne(
      { _id: id, status: mongoose.trusted({ $in: ['queued', 'processing'] }) },
      { $set: { status: 'failed', failedReason: reason } },
    ).exec();
  },
  findDoneExpired(now: Date, limit = 500) {
    return ExportModel.find({ status: 'done', expiresAt: mongoose.trusted({ $lte: now }) })
      .limit(limit)
      .lean<ExportDoc[]>()
      .exec();
  },
  markExpired(id: Types.ObjectId) {
    return ExportModel.updateOne({ _id: id, status: 'done' }, { $set: { status: 'expired' } }).exec();
  },
  findInFlightBefore(before: Date, limit = 500) {
    return ExportModel.find({ status: mongoose.trusted({ $in: ['queued', 'processing'] }), updatedAt: mongoose.trusted({ $lt: before }) })
      .limit(limit)
      .lean<ExportDoc[]>()
      .exec();
  },
};
