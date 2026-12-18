import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

/**
 * 03 §4.3 — alias aprendidos: firma de texto del banco ↔ firma de ventas (`refSig`, nunca
 * números). F3 solo los lee como entrada del motor; F4 los aprende al confirmar/rechazar.
 */
const aliasSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    bankSig: { type: String, required: true, maxlength: 120 },
    salesSig: { type: String, required: true, maxlength: 120 },
    hits: { type: Number, required: true, default: 0 },
    rejects: { type: Number, required: true, default: 0 },
    source: { type: String, enum: ['learned', 'manual'], required: true, default: 'learned' },
    createdBy: { type: Schema.Types.ObjectId },
    fromMatchId: { type: Schema.Types.ObjectId },
    lastUsedAt: { type: Date },
  },
  { timestamps: true, collection: 'aliases' },
);
aliasSchema.index({ businessId: 1, bankSig: 1, salesSig: 1 }, { unique: true });

export const ALIAS_SOURCES = ['learned', 'manual'] as const;

export type AliasDoc = InferSchemaType<typeof aliasSchema> & { _id: Types.ObjectId };
export const AliasModel = model('Alias', aliasSchema);

/** Un alias se usa solo si hits ≥ 1 y hits > 2 · rejects (03 §4.3). */
export const aliasUsable = (a: Pick<AliasDoc, 'hits' | 'rejects'>): boolean => a.hits >= 1 && a.hits > 2 * a.rejects;
