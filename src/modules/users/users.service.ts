import argon2 from 'argon2';
import { Types } from 'mongoose';
import { usersRepo } from './users.repo.js';
import type { Role, UserDoc } from './users.model.js';

// Parámetros OWASP para argon2id (m=19 MiB, t=2, p=1).
const ARGON2_OPTS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

let dummyHash: Promise<string> | undefined;
/** Hash ficticio para igualar el tiempo de respuesta cuando el email no existe. */
const getDummyHash = () => (dummyHash ??= argon2.hash('cuadreflow-dummy-password', ARGON2_OPTS));

export type PublicUser = Pick<UserDoc, 'email' | 'name' | 'role'> & { id: string; businessId: string };

export function toPublicUser(u: UserDoc): PublicUser {
  return { id: u._id.toString(), businessId: u.businessId.toString(), email: u.email, name: u.name, role: u.role };
}

export const usersService = {
  hashPassword: (plain: string) => argon2.hash(plain, ARGON2_OPTS),

  async createUser(input: { businessId?: string; email: string; name: string; role: Role; password: string }) {
    const businessId = input.businessId
      ? new Types.ObjectId(input.businessId)
      : ((await usersRepo.findAnyBusinessId())?.businessId ?? new Types.ObjectId());
    const passwordHash = await this.hashPassword(input.password);
    const user = await usersRepo.create({
      businessId,
      email: input.email,
      name: input.name,
      role: input.role,
      passwordHash,
    });
    return toPublicUser(user);
  },

  /** Cambia la contraseña y cierra todas las sesiones abiertas del usuario. null si no existe. */
  async setPassword(input: { email: string; password: string }) {
    const user = await usersRepo.setPasswordHash(input.email, await this.hashPassword(input.password));
    return user ? toPublicUser(user) : null;
  },

  /** Devuelve el usuario si las credenciales son válidas; null en cualquier otro caso. */
  async verifyCredentials(email: string, password: string): Promise<UserDoc | null> {
    const user = await usersRepo.findByEmailWithHash(email);
    if (!user || !user.active) {
      await argon2.verify(await getDummyHash(), password).catch(() => false);
      return null;
    }
    const ok = await argon2.verify(user.passwordHash, password).catch(() => false);
    if (!ok) return null;
    await usersRepo.touchLogin(user._id);
    return user;
  },

  findActiveById: (id: string) => usersRepo.findActiveById(id),
};
