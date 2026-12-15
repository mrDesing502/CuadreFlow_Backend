import request from 'supertest';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createRedis } from '../src/lib/queue/redis.js';
import { setupTestApp, testEnv, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setupTestApp();
});
afterAll(async () => {
  await ctx.close();
});

describe('GET /health', () => {
  it('responde 200 sin consultar dependencias y devuelve X-Request-Id', async () => {
    const res = await request(ctx.app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
    expect(typeof res.body.uptimeS).toBe('number');
    expect(res.headers['x-request-id']).toMatch(/^[\w-]{8,64}$/);
  });

  it('reutiliza un X-Request-Id seguro y descarta uno inseguro', async () => {
    const ok = await request(ctx.app).get('/health').set('X-Request-Id', 'abc12345-xyz');
    expect(ok.headers['x-request-id']).toBe('abc12345-xyz');
    const bad = await request(ctx.app).get('/health').set('X-Request-Id', '<script>');
    expect(bad.headers['x-request-id']).not.toBe('<script>');
  });

  it('incluye cabeceras de helmet y no expone x-powered-by', async () => {
    const res = await request(ctx.app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('GET /ready', () => {
  it('responde 200 con Mongo y Redis arriba', async () => {
    const res = await request(ctx.app).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mongo: 'up', redis: 'up' });
  });

  it('responde 503 si Redis no está disponible', async () => {
    const env = testEnv();
    const deadRedis = createRedis(env.REDIS_URL);
    await deadRedis.quit();
    const app = createApp({ env, logger: pino({ level: 'silent' }), redis: deadRedis });
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ mongo: 'up', redis: 'down' });
  });

  it('responde 503 durante el apagado', async () => {
    const app = createApp({ env: testEnv(), logger: pino({ level: 'silent' }), redis: ctx.redis, isShuttingDown: () => true });
    expect((await request(app).get('/ready')).status).toBe(503);
  });
});

describe('CORS', () => {
  it('permite solo orígenes de la lista blanca, con credenciales', async () => {
    const ok = await request(ctx.app).get('/health').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await request(ctx.app).get('/health').set('Origin', 'https://evil.example');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('formato de error', () => {
  it('ruta inexistente fuera de la API → 404 con {code,message,details,requestId}', async () => {
    const res = await request(ctx.app).get('/no-existe');
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({
      code: 'NOT_FOUND',
      message: expect.any(String),
      details: [],
      requestId: res.headers['x-request-id'],
    });
  });
});
