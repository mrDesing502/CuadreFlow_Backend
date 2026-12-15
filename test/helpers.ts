import mongoose from 'mongoose';
import { pino } from 'pino';
import { inject } from 'vitest';
import type { Redis } from 'ioredis';
import { parseEnv } from '../src/config/env.js';
import { connectMongo } from '../src/lib/db/mongo.js';
import { createRedis } from '../src/lib/queue/redis.js';
import { createApp } from '../src/app.js';

export const TEST_ORIGIN = 'http://localhost:5173';

/**
 * Redis real: TEST_REDIS_URL o, si no existe, REDIS_URL (de .env) con la base 15,
 * que se vacía al empezar cada archivo. Requiere `docker compose up -d redis`.
 */
export function testRedisUrl(): string {
  const explicit = process.env.TEST_REDIS_URL;
  if (explicit) return explicit;
  const base = process.env.REDIS_URL;
  if (!base) throw new Error('Define TEST_REDIS_URL o REDIS_URL (.env) y levanta Redis: docker compose up -d redis');
  const u = new URL(base);
  u.pathname = '/15';
  return u.toString();
}

export function testEnv(overrides: Record<string, string> = {}) {
  return parseEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    TRUST_PROXY: 'false',
    CORS_ORIGINS: TEST_ORIGIN,
    MONGO_URI: inject('mongoUri'),
    REDIS_URL: testRedisUrl(),
    ...overrides,
  });
}

export interface TestContext {
  redis: Redis;
  app: ReturnType<typeof createApp>;
  close: () => Promise<void>;
}

export async function setupTestApp(overrides: Record<string, string> = {}): Promise<TestContext> {
  const env = testEnv(overrides);
  const logger = pino({ level: 'silent' });
  if (mongoose.connection.readyState === 0) await connectMongo(env.MONGO_URI, logger);
  await mongoose.connection.db?.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
  const redis = createRedis(env.REDIS_URL);
  await redis.flushdb();
  const app = createApp({ env, logger, redis });
  return {
    redis,
    app,
    close: async () => {
      await redis.quit();
      await mongoose.disconnect();
    },
  };
}

/** Extrae el valor de la cookie de sesión de un Set-Cookie. */
export function sessionCookie(setCookie: string[] | string | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const c = list.find((v) => v.startsWith('__Host-cf_sid='));
  if (!c) throw new Error('sin cookie de sesión');
  return c.split(';')[0] ?? '';
}
