import { Schema, model, type InferSchemaType, type Types } from 'mongoose';
import { FILE_TYPES, SOURCES } from '../templates/templates.model.js';

export const IMPORT_STATUSES = ['queued', 'processing', 'done', 'failed'] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];
/** Máximo de errores de fila guardados (02 §1.4: nunca un array sin límite). */
export const MAX_ERRORS_SAMPLE = 50;

const statsSchema = new Schema(
  {
    rows: { type: Number, default: 0 },
    inserted: { type: Number, default: 0 },
    dupInFile: { type: Number, default: 0 },
    dupCrossImport: { type: Number, default: 0 },
    outOfPeriod: { type: Number, default: 0 },
    rejected: { type: Number, default: 0 },
  },
  { _id: false },
);

/** 02 §1.4 — un archivo subido (o un arrastre, F4). */
const importSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    periodId: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, enum: ['file', 'carryover'], required: true, default: 'file' },
    source: { type: String, enum: SOURCES, required: true },
    /** Solo `carryover`: período cerrado del que vienen las filas arrastradas. */
    carriedFromPeriodId: { type: Schema.Types.ObjectId },
    templateId: { type: Schema.Types.ObjectId },
    /** Copia de la plantilla usada (reproducibilidad aunque luego se edite o borre). */
    templateSnapshot: { type: Schema.Types.Mixed },
    fileName: { type: String, maxlength: 255 },
    fileType: { type: String, enum: FILE_TYPES },
    /** Nombre en disco (UUID) dentro de UPLOAD_DIR. Nunca deriva del nombre original. */
    storedName: { type: String, match: /^[0-9a-f-]{36}$/ },
    fileHash: { type: Buffer },
    sizeBytes: { type: Number },
    status: { type: String, enum: IMPORT_STATUSES, required: true, default: 'queued' },
    jobId: { type: String, maxlength: 80 },
    createdBy: { type: Schema.Types.ObjectId },
    stats: { type: statsSchema, required: true, default: () => ({}) },
    errorsSample: {
      type: [{ _id: false, row: Number, code: String, message: String }],
      default: [],
      validate: { validator: (v: unknown[]) => v.length <= MAX_ERRORS_SAMPLE, message: 'errorsSample excede el máximo' },
    },
    dateRange: { type: new Schema({ minDay: Number, maxDay: Number }, { _id: false }) },
    currencies: { type: [String], default: undefined },
    failedReason: { type: String, maxlength: 300 },
    durationMs: { type: Number },
    peakRssMb: { type: Number },
    finishedAt: { type: Date },
    /** Solo en `failed`: TTL (02 §5.1). */
    expiresAt: { type: Date },
    /** Marca de que el barrido ya borró las transacciones parciales de un import fallido. */
    cleanedAt: { type: Date },
  },
  { timestamps: true, collection: 'imports' },
);

// Archivo duplicado: la inserción falla con E11000 → 409 (los `failed` no bloquean el reintento).
importSchema.index(
  { businessId: 1, fileHash: 1 },
  {
    unique: true,
    partialFilterExpression: { kind: 'file', status: { $in: ['queued', 'processing', 'done'] } },
    name: 'uniq_file_per_business',
  },
);
// Un solo arrastre por (destino, fuente, origen): el cierre reanudable hace upsert (02 §4.3).
importSchema.index(
  { businessId: 1, periodId: 1, source: 1, carriedFromPeriodId: 1 },
  { unique: true, partialFilterExpression: { kind: 'carryover' }, name: 'uniq_carryover_per_source' },
);
importSchema.index({ businessId: 1, periodId: 1, status: 1, createdAt: -1 });
importSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// Barrido de `maintenance`: imports atascados y fallidos sin limpiar.
importSchema.index({ status: 1, updatedAt: 1 });

export type ImportDoc = InferSchemaType<typeof importSchema> & { _id: Types.ObjectId };
export const ImportModel = model('Import', importSchema);
