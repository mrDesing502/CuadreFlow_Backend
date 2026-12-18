import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

/**
 * 02 §1.1 — un documento por negocio. Versión mínima para F3: solo `matching` (ajustes del
 * motor sobre los valores por defecto, incluidas las comisiones por procesador). F4 añade la
 * edición (`PUT /settings` con `version`), la retención y el resto de campos.
 */
const settingsSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    matching: { type: Schema.Types.Mixed, default: {} },
    retention: { months: { type: Number, default: 12 } },
    version: { type: Number, required: true, default: 1 },
  },
  { timestamps: true, collection: 'settings' },
);
settingsSchema.index({ businessId: 1 }, { unique: true });

export type SettingsDoc = InferSchemaType<typeof settingsSchema> & { _id: Types.ObjectId };
export const SettingsModel = model('Settings', settingsSchema);
