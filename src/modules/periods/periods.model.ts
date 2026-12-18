import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

export const PERIOD_STATUSES = ['open', 'closing', 'closed', 'purging'] as const;
export type PeriodStatus = (typeof PERIOD_STATUSES)[number];

const carrySchema = (peer: 'toPeriodId' | 'fromPeriodId') =>
  new Schema(
    { [peer]: { type: Schema.Types.ObjectId, required: true }, importIds: { type: [Schema.Types.ObjectId], default: [] }, count: { type: Number, default: 0 } },
    { _id: false },
  );

/**
 * 02 §1.3 — versión mínima para F1 (ligar imports a un período y detectar `outOfPeriod`).
 * F4 añade el ciclo de cierre, el arrastre y `activeReconciliationId`.
 */
const periodSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    key: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    /** Instantes reales: medianoche de Guatemala (UTC-6) = 06:00Z. `endsAt` exclusivo. */
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, required: true },
    status: { type: String, enum: PERIOD_STATUSES, required: true, default: 'open' },
    writeSeq: { type: Number, required: true, default: 0 },
    version: { type: Number, required: true, default: 1 },
    /** F4: arrastre al cerrar (hacia el período siguiente) y, en el destino, de dónde viene. */
    carryover: { type: carrySchema('toPeriodId') },
    carriedIn: { type: carrySchema('fromPeriodId') },
    closedAt: { type: Date },
    closedBy: { type: Schema.Types.ObjectId },
    reopenedAt: { type: Date },
    reopenedBy: { type: Schema.Types.ObjectId },
    reopenReason: { type: String, maxlength: 500 },
  },
  { timestamps: true, collection: 'periods' },
);

periodSchema.index({ businessId: 1, key: 1 }, { unique: true });
periodSchema.index({ businessId: 1, status: 1, key: -1 });

export type PeriodDoc = InferSchemaType<typeof periodSchema> & { _id: Types.ObjectId };
export const PeriodModel = model('Period', periodSchema);
