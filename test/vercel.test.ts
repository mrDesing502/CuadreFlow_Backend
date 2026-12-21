import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import handler from '../api/index.js';
import * as queuesModule from '../src/lib/queue/queues.js';
import { TEST_ORIGIN, testRedisUrl } from './helpers.js';

vi.mock('../src/lib/queue/queues.js', async (importOriginal) => {
  const actual = await importOriginal<typeof queuesModule>();
  return { ...actual, createQueues: vi.fn(actual.createQueues) };
});

// Antes de pisar REDIS_URL: testRedisUrl() la lee.
const redisUrl = testRedisUrl();

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-vercel-'));
  const vars = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    TRUST_PROXY: '1',
    CORS_ORIGINS: TEST_ORIGIN,
    MONGO_URI: inject('mongoUri'),
    REDIS_URL: redisUrl,
    JOB_DRIVER: 'inline',
    STORAGE_DRIVER: 'disk',
    UPLOAD_DIR: join(dir, 'uploads'),
    EXPORT_DIR: join(dir, 'exports'),
  };
  for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
});
afterAll(async () => {
  await handler.close();
  vi.unstubAllEnvs();
});

describe('función de Vercel', () => {
  it('un arranque fallido responde 503 y no queda cacheado', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    // Redis en un puerto cerrado.
    vi.stubEnv('REDIS_URL', 'redis://:contrasena-larga@127.0.0.1:1/0');
    const failed = await request(handler).get('/health');
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('SERVICE_UNAVAILABLE');
    // Entorno inválido: tampoco termina el proceso.
    vi.stubEnv('REDIS_URL', '');
    expect((await request(handler).get('/health')).status).toBe(503);
    expect(stderr).toHaveBeenCalled();
    stderr.mockRestore();

    vi.stubEnv('REDIS_URL', redisUrl);
    const health = await request(handler).get('/health');
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ status: 'ok' });
  });

  it('Express recibe la ruta original; con inline no se crea BullMQ', async () => {
    const ready = await request(handler).get('/ready');
    expect(ready.status).toBe(200);
    expect((await request(handler).get('/api/v1/auth/me')).status).toBe(401);
    expect(queuesModule.createQueues).not.toHaveBeenCalled();
  });
});
