import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

export const EXPORT_FORMATS = ['xlsx', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export const EXPORT_CONTENT_TYPES: Record<ExportFormat, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
};
export const EXPORT_STATUSES = ['queued', 'processing', 'done', 'failed', 'expired'] as const;
export type ExportStatus = (typeof EXPORT_STATUSES)[number];

/** Un archivo exportado (01 §3 Exports): el worker lo escribe en `EXPORT_DIR/<id>.<format>`. */
const exportSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    reconciliationId: { type: Schema.Types.ObjectId, required: true },
    /** Corrida activa al crear: el export es una foto de esa corrida. */
    runId: { type: Schema.Types.ObjectId, required: true },
    periodId: { type: Schema.Types.ObjectId, required: true },
    format: { type: String, enum: EXPORT_FORMATS, required: true },
    status: { type: String, enum: EXPORT_STATUSES, required: true, default: 'queued' },
    sizeBytes: { type: Number },
    expiresAt: { type: Date },
    failedReason: { type: String, maxlength: 300 },
    createdBy: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true, collection: 'exports' },
);
exportSchema.index({ businessId: 1, reconciliationId: 1, createdAt: -1 });
// Barrido de `maintenance`: caducados por estado y fecha.
exportSchema.index({ status: 1, expiresAt: 1 });

export type ExportDoc = InferSchemaType<typeof exportSchema> & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };
export const ExportModel = model('Export', exportSchema);
