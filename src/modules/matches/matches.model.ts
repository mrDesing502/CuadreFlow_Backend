import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

export const MATCH_STATUSES = ['auto', 'suggested', 'confirmed', 'rejected'] as const;
export type MatchStatusDb = (typeof MATCH_STATUSES)[number];
export const MATCH_PASSES = ['manual', 'P1', 'P2', 'P3a', 'P3b', 'P4', 'P5'] as const;

/**
 * 02 §1.7 — parejas 1:1, 1:N y N:1 de una corrida. Montos y referencias desnormalizados: la tabla
 * se pagina sin `$lookup` (las transacciones son inmutables).
 */
const matchSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    reconciliationId: { type: Schema.Types.ObjectId, required: true },
    runId: { type: Schema.Types.ObjectId, required: true },
    periodId: { type: Schema.Types.ObjectId, required: true },
    /** H(ids de banco ordenados | ids de ventas ordenados): idempotencia y herencia. */
    pairKey: { type: Buffer, required: true },
    kind: { type: String, enum: ['1:1', '1:N', 'N:1'], required: true },
    pass: { type: String, enum: MATCH_PASSES, required: true },
    status: { type: String, enum: MATCH_STATUSES, required: true },
    score: { type: Number, required: true, min: 0, max: 100 },
    breakdown: { type: Schema.Types.Mixed, required: true },
    bankTxIds: { type: [Schema.Types.ObjectId], required: true },
    salesTxIds: { type: [Schema.Types.ObjectId], required: true },
    bankAmountCents: { type: Number, required: true },
    salesAmountCents: { type: Number, required: true },
    expectedCents: { type: Number, required: true },
    diffCents: { type: Number, required: true },
    currency: { type: String, required: true },
    dayMin: { type: Number, required: true },
    dayDiff: { type: Number, required: true },
    refBank: { type: String, maxlength: 120 },
    refSales: { type: String, maxlength: 120 },
    interchangeable: { type: Boolean, default: false },
    alternatives: { type: Number, default: 0 },
    /** Defensa en profundidad (03 §2.5): una transacción no puede estar en dos matches activos. */
    active: { type: Boolean, required: true, default: true },
    inheritedFrom: { type: Schema.Types.ObjectId },
    reviewedAt: { type: Date },
    version: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date },
  },
  { timestamps: true, collection: 'matches' },
);

matchSchema.index({ businessId: 1, runId: 1, pairKey: 1 }, { unique: true });
matchSchema.index(
  { businessId: 1, runId: 1, bankTxIds: 1 },
  { unique: true, partialFilterExpression: { active: true }, name: 'uniq_active_bank_tx' },
);
matchSchema.index(
  { businessId: 1, runId: 1, salesTxIds: 1 },
  { unique: true, partialFilterExpression: { active: true }, name: 'uniq_active_sales_tx' },
);
// Tabla de revisión (F4): por estado, de menor score a mayor, cursor (score, _id).
matchSchema.index({ businessId: 1, runId: 1, status: 1, score: 1, _id: 1 });
matchSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type MatchDoc = InferSchemaType<typeof matchSchema> & { _id: Types.ObjectId };
export const MatchModel = model('Match', matchSchema);
