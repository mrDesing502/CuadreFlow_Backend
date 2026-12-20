import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

export const ROLES = ['owner', 'reviewer'] as const;
export type Role = (typeof ROLES)[number];

const userSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    role: { type: String, enum: ROLES, required: true },
    // Nunca sale en consultas salvo que se pida con select('+passwordHash').
    passwordHash: { type: String, required: true, select: false },
    active: { type: Boolean, required: true, default: true },
    lastLoginAt: { type: Date },
    // Sube al cambiar la contraseña: las sesiones creadas con otra versión dejan de valer. Sin campo = 0.
    sessionVersion: { type: Number, required: true, default: 0 },
  },
  { timestamps: true, collection: 'users' },
);

// Excepción a "businessId primero": el login busca por email sin conocer el negocio,
// así que el email es único global.
userSchema.index({ email: 1 }, { unique: true });
userSchema.index({ businessId: 1, role: 1 });

export type UserDoc = InferSchemaType<typeof userSchema> & { _id: Types.ObjectId };
export const UserModel = model('User', userSchema);
