import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { ROLES } from '../users/users.model.js';

/**
 * Sesiones opacas en Redis. La cookie lleva un token aleatorio de 256 bits; en Redis
 * solo se guarda su SHA-256, así un volcado de Redis no permite secuestrar sesiones.
 */
const sessionSchema = z.object({
  userId: z.string(),
  businessId: z.string(),
  role: z.enum(ROLES),
  /** `sessionVersion` del usuario al iniciar sesión. Las sesiones anteriores al campo cuentan como 0. */
  sv: z.number().int().default(0),
});
export type SessionData = z.infer<typeof sessionSchema>;

const key = (token: string) => `cf:sess:${createHash('sha256').update(token).digest('hex')}`;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function createSessionStore(redis: Redis, ttlSeconds: number) {
  return {
    ttlSeconds,
    async create(data: SessionData): Promise<string> {
      const token = randomBytes(32).toString('base64url');
      await redis.set(key(token), JSON.stringify(data), 'EX', ttlSeconds);
      return token;
    },
    async get(token: string): Promise<SessionData | null> {
      if (!TOKEN_RE.test(token)) return null;
      const raw = await redis.get(key(token));
      if (!raw) return null;
      const parsed = sessionSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    },
    async destroy(token: string): Promise<void> {
      if (TOKEN_RE.test(token)) await redis.del(key(token));
    },
  };
}
export type SessionStore = ReturnType<typeof createSessionStore>;
