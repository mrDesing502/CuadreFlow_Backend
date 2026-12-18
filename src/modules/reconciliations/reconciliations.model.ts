import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

export const RUN_STATUSES = ['queued', 'running', 'done', 'failed', 'superseded'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * La conciliación de un período (01 §3.4): un documento por (negocio, período) que apunta a la
 * corrida vigente (`activeRunId`). Cada ejecución del motor es una corrida nueva (02 §4.4): el
 * tablero sigue mostrando la vigente mientras la nueva corre, y al terminar se conmuta el puntero.
 */
const reconciliationSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    periodId: { type: Schema.Types.ObjectId, required: true },
    activeRunId: { type: Schema.Types.ObjectId, default: null },
    lastRunNo: { type: Number, required: true, default: 0 },
    version: { type: Number, required: true, default: 1 },
    /** F4 (reapertura): sus datos cambiaron (p. ej. se borró el arrastre) y hace falta un rerun. Lo limpia la publicación de una corrida. */
    stale: { type: Boolean, default: false },
    staleReason: { type: String, maxlength: 200 },
  },
  { timestamps: true, collection: 'reconciliations' },
);
reconciliationSchema.index({ businessId: 1, periodId: 1 }, { unique: true });

export type ReconciliationDoc = InferSchemaType<typeof reconciliationSchema> & { _id: Types.ObjectId };
export const ReconciliationModel = model('Reconciliation', reconciliationSchema);

/** 02 §1.6 — una corrida del motor: foto fija de imports y settings, estado y estadísticas. */
const runSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    reconciliationId: { type: Schema.Types.ObjectId, required: true },
    periodId: { type: Schema.Types.ObjectId, required: true },
    runNo: { type: Number, required: true },
    status: { type: String, enum: RUN_STATUSES, required: true, default: 'queued' },
    jobId: { type: String, required: true, maxlength: 80 },
    /** Imports `done` del período al encolar (foto fija). */
    importIds: { type: [Schema.Types.ObjectId], required: true },
    /** Copia de los parámetros del motor: la corrida se puede explicar aunque cambien. */
    settingsSnapshot: { type: Schema.Types.Mixed, required: true },
    /** Corrida anterior de la que se heredan las decisiones manuales. */
    seededFromRunId: { type: Schema.Types.ObjectId, default: null },
    createdBy: { type: Schema.Types.ObjectId },
    stats: { type: Schema.Types.Mixed },
    failedReason: { type: String, maxlength: 300 },
    startedAt: { type: Date },
    finishedAt: { type: Date },
    /** Al pasar a `superseded`/`failed` (TTL, 02 §5). */
    expiresAt: { type: Date },
  },
  { timestamps: true, collection: 'reconciliation_runs' },
);
runSchema.index({ businessId: 1, reconciliationId: 1, runNo: -1 }, { unique: true });
// Una sola corrida en curso por período: el segundo POST simultáneo falla con E11000 → 409.
runSchema.index(
  { businessId: 1, periodId: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ['queued', 'running'] } }, name: 'uniq_active_run_per_period' },
);
runSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type RunDoc = InferSchemaType<typeof runSchema> & { _id: Types.ObjectId };
export const RunModel = model('ReconciliationRun', runSchema);
