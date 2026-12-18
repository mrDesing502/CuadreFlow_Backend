import { Schema, model, type InferSchemaType } from 'mongoose';

/** Acciones auditables (00-decisiones: trazabilidad mínima). F4 añadirá confirm/reject/close/reopen. */
export const ACTIVITY_ACTIONS = [
  'auth.login',
  'auth.logout',
  'match.confirm',
  'match.reject',
  'match.rematch',
  'match.manual',
  'export.create',
  'period.create',
  'period.close',
  'period.reopen',
  'period.purge',
  'settings.update',
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

const activitySchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, enum: ACTIVITY_ACTIONS, required: true },
    entityType: { type: String, maxlength: 40 },
    entityId: { type: Schema.Types.ObjectId },
    reason: { type: String, maxlength: 500 },
    requestId: { type: String, maxlength: 64 },
  },
  // Registro inmutable: solo createdAt.
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'activity' },
);

activitySchema.index({ businessId: 1, createdAt: -1 });
activitySchema.index({ businessId: 1, entityType: 1, entityId: 1, createdAt: -1 });

export type ActivityDoc = InferSchemaType<typeof activitySchema>;
export const ActivityModel = model('Activity', activitySchema);
