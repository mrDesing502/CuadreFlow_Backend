import type { Types } from 'mongoose';
import { UserModel, type Role, type UserDoc } from './users.model.js';

export const usersRepo = {
  findByEmailWithHash(email: string) {
    return UserModel.findOne({ email: email.toLowerCase() }).select('+passwordHash').lean<UserDoc>().exec();
  },
  findActiveById(id: string | Types.ObjectId) {
    return UserModel.findOne({ _id: id, active: true }).lean<UserDoc>().exec();
  },
  async create(data: { businessId: Types.ObjectId; email: string; name: string; role: Role; passwordHash: string }) {
    const doc = await UserModel.create(data);
    return doc.toObject() as UserDoc;
  },
  touchLogin(id: Types.ObjectId) {
    return UserModel.updateOne({ _id: id }, { $set: { lastLoginAt: new Date() } }).exec();
  },
  findAnyBusinessId() {
    return UserModel.findOne({}, { businessId: 1 }).lean<Pick<UserDoc, 'businessId' | '_id'>>().exec();
  },
};
