import { Types } from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { createApp } from '../../../app.js';
import { createInlineQueues, HEARTBEAT_STALE_MS } from '../../../lib/queue/inline.js';
import { JobRunModel } from '../../../lib/queue/jobRuns.model.js';
import { createStorages } from '../../../lib/storage/index.js';
import { createProcessors } from '../../../workers/processors.js';
import { MatchModel } from '../../matches/matches.model.js';
import { RunModel } from '../../reconciliations/reconciliations.model.js';
import { reconciliationsRepo } from '../../reconciliations/reconciliations.repo.js';
import { CRON_LOCK_ID } from '../cron.routes.js';

const SECRET = 'secreto-de-cron-para-pruebas-0123456789';
const URL_PATH = '/api/cron/maintenance';
const log = pino({ level: 'silent' });
let ctx: TestContext;

beforeAll(async () => {
  ctx = await setupTestApp({ CRON_SECRET: SECRET });
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await ctx.redis.flushdb(); // cupo del rate limit
});

const call = (app = ctx.app, auth: string | null = `Bearer ${SECRET}`) => {
  const req = request(app).get(URL_PATH);
  return auth === null ? req : req.set('Authorization', auth);
};

/** Corrida `running` sin cambios desde hace una hora. */
async function stuckRun(jobId?: string, ageMs = 3_600_000) {
  const id = new Types.ObjectId();
  const run = await RunModel.create({
    _id: id,
    businessId: new Types.ObjectId(),
    reconciliationId: new Types.ObjectId(),
    periodId: new Types.ObjectId(),
    runNo: 1,
    status: 'running',
    jobId: jobId ?? `match-${new Types.ObjectId().toString()}-${id.toString()}`,
    importIds: [],
    settingsSnapshot: {},
  });
  await RunModel.collection.updateOne({ _id: id }, { $set: { updatedAt: new Date(Date.now() - ageMs) } });
  return run;
}
const statusOf = async (id: Types.ObjectId) => (await RunModel.findById(id).lean().orFail()).status;

describe('GET /api/cron/maintenance', () => {
  it.each([
    ['sin cabecera', null],
    ['secreto erróneo', 'Bearer otro-secreto-de-cron-para-pruebas-000000'],
    ['sin Bearer', SECRET],
    ['Bearer vacío', 'Bearer'],
    ['otro esquema', `Basic ${SECRET}`],
    ['Bearer con sobrante', `Bearer ${SECRET} extra`],
  ])('401 genérico: %s', async (_name, auth) => {
    const res = await call(ctx.app, auth);
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: 'UNAUTHORIZED', details: [] });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
  });

  it('limita los intentos fallidos', async () => {
    for (let i = 0; i < 10; i++) await call(ctx.app, null);
    expect((await call(ctx.app, null)).status).toBe(429);
  });

  it('200 con contadores, sin cabeceras CORS y sin exigir Origin', async () => {
    const res = await call().set('Origin', 'https://otro.ejemplo.com');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({ importsFailed: 0, closesRequeued: 0, runsFailed: 0, purge: { periodsPurged: 0 } });
  });

  it('con una ejecución en curso responde alreadyRunning; sin latido se retoma', async () => {
    await JobRunModel.deleteMany({});
    await JobRunModel.create({ _id: CRON_LOCK_ID, queue: 'lock', name: CRON_LOCK_ID, token: 't', state: 'active', heartbeatAt: new Date() });
    const busy = await call();
    expect(busy.status).toBe(200);
    expect(busy.body.data).toEqual({ alreadyRunning: true });

    await JobRunModel.updateOne({ _id: CRON_LOCK_ID }, { $set: { heartbeatAt: new Date(Date.now() - HEARTBEAT_STALE_MS - 1000) } });
    expect((await call()).body.data).toHaveProperty('runsFailed');
    expect((await JobRunModel.findById(CRON_LOCK_ID).lean().orFail()).state).toBe('completed');
  });

  it('marca failed la corrida match atascada y respeta las recientes o con job vivo', async () => {
    const lost = await stuckRun();
    const recent = await stuckRun(undefined, 0);
    const alive = await stuckRun();
    await ctx.queues.match.add('match', { reconciliationId: alive.reconciliationId.toString(), runId: alive._id.toString() }, { jobId: alive.jobId });
    const res = await call();
    expect(res.body.data.runsFailed).toBe(1);
    const after = await RunModel.findById(lost._id).lean().orFail();
    expect(after).toMatchObject({ status: 'failed', failedReason: 'La conciliación se interrumpió; vuelve a ejecutarla' });
    expect(after.expiresAt).toBeInstanceOf(Date);
    expect(await statusOf(recent._id)).toBe('running');
    expect(await statusOf(alive._id)).toBe('running');
  });

  it('con colas inline: el latido vencido del job libera la corrida', async () => {
    await RunModel.deleteMany({});
    const storage = createStorages(ctx.env);
    const queues = createInlineQueues({ log, factory: (q) => createProcessors(log, { env: ctx.env, queues: q, storage }) });
    const app = createApp({ env: ctx.env, logger: log, redis: ctx.redis, queues, storage });
    const run = await stuckRun();
    await JobRunModel.create({
      _id: run.jobId,
      queue: 'match',
      name: 'match',
      token: 't',
      state: 'active',
      heartbeatAt: new Date(Date.now() - HEARTBEAT_STALE_MS - 1000),
    });
    expect((await call(app)).body.data.runsFailed).toBe(1);
    expect(await statusOf(run._id)).toBe('failed');
  });

  it('markFailed no caduca los matches de una corrida ya publicada', async () => {
    const run = await stuckRun();
    await RunModel.updateOne({ _id: run._id }, { $set: { status: 'done' } });
    await MatchModel.collection.insertOne({ businessId: run.businessId, runId: run._id });
    expect(await reconciliationsRepo.markFailed(run, 'x')).toBe(false);
    expect((await MatchModel.collection.findOne({ runId: run._id }))?.expiresAt).toBeUndefined();
  });

  it('sin CRON_SECRET la ruta no está montada', async () => {
    const app = createApp({ env: { ...ctx.env, CRON_SECRET: undefined }, logger: log, redis: ctx.redis, queues: ctx.queues });
    expect((await call(app)).status).toBe(404);
  });
});
