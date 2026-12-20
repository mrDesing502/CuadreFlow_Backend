import type { Types } from 'mongoose';
import { UserModel, type Role, type UserDoc } from './users.model.js';

/** Forma única del correo: la usan la búsqueda y el límite de login por cuenta. */
export const normalizeEmail = (email: string) => email.toLowerCase();

export const usersRepo = {
  findByEmailWithHash(email: string) {
    return UserModel.findOne({ email: normalizeEmail(email) }).select('+passwordHash').lean<UserDoc>().exec();
  },
  findActiveById(id: string | Types.ObjectId) {
    return UserModel.findOne({ _id: id, active: true }).lean<UserDoc>().exec();
  },
  async create(data: { businessId: Types.ObjectId; email: string; name: string; role: Role; passwordHash: string }) {
    const doc = await UserModel.create(data);
    return doc.toObject() as UserDoc;
  },
  /** Hash nuevo e invalidación de sesiones en una sola operación atómica. */
  setPasswordHash(email: string, passwordHash: string) {
    return UserModel.findOneAndUpdate(
      { email: normalizeEmail(email) },
      { $set: { passwordHash }, $inc: { sessionVersion: 1 } },
      { returnDocument: 'after' },
    )
      .lean<UserDoc>()
      .exec();
  },
  touchLogin(id: Types.ObjectId) {
    return UserModel.updateOne({ _id: id }, { $set: { lastLoginAt: new Date() } }).exec();
  },
  findAnyBusinessId() {
    return UserModel.findOne({}, { businessId: 1 }).lean<Pick<UserDoc, 'businessId' | '_id'>>().exec();
  },
};
