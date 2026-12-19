import { Schema, model, type InferSchemaType, type Types } from 'mongoose';
import { ALERT_TYPES, SEVERITIES } from '../../engine/types.js';

export const ALERT_STATUSES = ['open', 'resolved', 'dismissed'] as const;

/** Alertas cuyo pendiente se arrastra al período siguiente (02 §4.3); emparejar a mano las resuelve. */
export const CARRY_ALERT_TYPES = ['pago_no_reportado', 'venta_sin_cobro', 'pendiente_acreditacion'] as const;

/**
 * 02 §1.8 + 03 §7 — alertas tipificadas con severidad y motivo legible. Los pendientes son
 * alertas (`pago_no_reportado`, `venta_sin_cobro`): el arrastre al cerrar (F4) es una consulta
 * indexada sobre esta colección.
 */
const alertSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    reconciliationId: { type: Schema.Types.ObjectId, required: true },
    runId: { type: Schema.Types.ObjectId, required: true },
    periodId: { type: Schema.Types.ObjectId, required: true },
    /** H(tipo | ids ordenados): idempotencia y herencia de `dismissed` entre corridas. */
    alertKey: { type: Buffer, required: true },
    type: { type: String, enum: ALERT_TYPES, required: true },
    severity: { type: String, enum: SEVERITIES, required: true },
    severityRank: { type: Number, required: true, min: 1, max: 4 },
    amountCents: { type: Number, required: true },
    currency: { type: String, required: true },
    txIds: { type: [Schema.Types.ObjectId], required: true },
    matchId: { type: Schema.Types.ObjectId },
    day: { type: Number, required: true },
    reason: {
      type: new Schema({ code: String, message: { type: String, maxlength: 400 }, params: Schema.Types.Mixed }, { _id: false }),
      required: true,
    },
    status: { type: String, enum: ALERT_STATUSES, required: true, default: 'open' },
    carried: { type: Boolean, default: false },
    resolvedAt: { type: Date },
    version: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date },
  },
  { timestamps: true, collection: 'alerts' },
);

alertSchema.index({ businessId: 1, runId: 1, alertKey: 1 }, { unique: true });
// Filtro por tipo ordenado por severidad; sin tipo usa el prefijo hasta `status`.
alertSchema.index({ businessId: 1, runId: 1, status: 1, type: 1, severityRank: -1, _id: -1 });
alertSchema.index({ businessId: 1, runId: 1, status: 1, severityRank: -1, _id: -1 });
alertSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type AlertDoc = InferSchemaType<typeof alertSchema> & { _id: Types.ObjectId };
export const AlertModel = model('Alert', alertSchema);
