import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mongoose from 'mongoose';
import request from 'supertest';
import { pino } from 'pino';
import { inject } from 'vitest';
import type { Redis } from 'ioredis';
import { parseEnv } from '../src/config/env.js';
import { connectMongo } from '../src/lib/db/mongo.js';
import { createRedis } from '../src/lib/queue/redis.js';
import { createApp } from '../src/app.js';
import { closeQueues, createQueues, type Queues } from '../src/lib/queue/queues.js';
import { ensureUploadDir } from '../src/lib/files/storage.js';
import { seedSystemTemplates } from '../src/modules/templates/templates.seeds.js';
import { usersService } from '../src/modules/users/users.service.js';
import type { Role } from '../src/modules/users/users.model.js';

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
  bull: Redis;
  queues: Queues;
  env: ReturnType<typeof testEnv>;
  uploadDir: string;
  app: ReturnType<typeof createApp>;
  close: () => Promise<void>;
}

/**
 * App de prueba: Mongo en memoria (vacío), Redis real base 15 (vacío), colas BullMQ reales,
 * UPLOAD_DIR temporal propio y plantillas de sistema sembradas.
 */
export async function setupTestApp(overrides: Record<string, string> = {}): Promise<TestContext> {
  const uploadDir = overrides.UPLOAD_DIR ?? (await mkdtemp(join(tmpdir(), 'cf-uploads-')));
  const env = testEnv({ UPLOAD_RATE_LIMIT_MAX: '1000', ...overrides, UPLOAD_DIR: uploadDir });
  const logger = pino({ level: 'silent' });
  if (mongoose.connection.readyState === 0) await connectMongo(env.MONGO_URI, logger);
  await mongoose.connection.db?.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
  await seedSystemTemplates();
  await ensureUploadDir(uploadDir);
  const redis = createRedis(env.REDIS_URL);
  await redis.flushdb();
  const bull = createRedis(env.REDIS_URL, { forBullmq: true });
  const queues = createQueues(bull);
  const app = createApp({ env, logger, redis, queues });
  return {
    redis,
    bull,
    queues,
    env,
    uploadDir,
    app,
    close: async () => {
      await closeQueues(queues);
      await Promise.all([redis.quit(), bull.quit()]);
      await mongoose.disconnect();
    },
  };
}

export const TEST_PASSWORD = 'contrasena-de-prueba-123';

/** Crea un usuario (opcionalmente en un negocio dado) y devuelve su cookie de sesión. */
export async function createAndLogin(
  app: TestContext['app'],
  input: { email: string; role: Role; businessId?: string },
): Promise<{ cookie: string; businessId: string; userId: string }> {
  const user = await usersService.createUser({ ...input, name: input.email.split('@')[0] ?? 'u', password: TEST_PASSWORD });
  const res = await request(app).post('/api/v1/auth/login').send({ email: input.email, password: TEST_PASSWORD });
  if (res.status !== 200) throw new Error(`login falló: ${res.status}`);
  return { cookie: sessionCookie(res.headers['set-cookie']), businessId: user.businessId, userId: user.id };
}

/** Extrae el valor de la cookie de sesión de un Set-Cookie. */
export function sessionCookie(setCookie: string[] | string | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const c = list.find((v) => v.startsWith('__Host-cf_sid='));
  if (!c) throw new Error('sin cookie de sesión');
  return c.split(';')[0] ?? '';
}
