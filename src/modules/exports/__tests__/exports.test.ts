import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Types, type Model } from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, testEnv, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { createApp } from '../../../app.js';
import { ActivityModel as ActivityM } from '../../activity/activity.model.js';
import { PeriodModel as PeriodM } from '../../periods/periods.model.js';
import { ReconciliationModel as ReconM, RunModel as RunM } from '../../reconciliations/reconciliations.model.js';
import { ExportModel as ExportM } from '../exports.model.js';

type Loose = Model<{ _id: Types.ObjectId; [k: string]: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ActivityModel = ActivityM as unknown as Loose;
const PeriodModel = PeriodM as unknown as Loose;
const ReconciliationModel = ReconM as unknown as Loose;
const RunModel = RunM as unknown as Loose;
const ExportModel = ExportM as unknown as Loose;

let ctx: TestContext;
let exportDir: string;
let owner: { cookie: string; businessId: string; userId: string };
let reviewer: { cookie: string };
let other: { cookie: string };
let seq = 0;
const oid = () => new Types.ObjectId();
const api = (m: 'get' | 'post', path: string, cookie = owner.cookie) =>
  request(ctx.app)[m](`/api/v1${path}`).set('Cookie', cookie).set('Origin', TEST_ORIGIN);

beforeAll(async () => {
  exportDir = await mkdtemp(join(tmpdir(), 'cf-exports-'));
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50', EXPORT_DIR: exportDir });
  owner = await createAndLogin(ctx.app, { email: 'dueno@e.test', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'rev@e.test', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@e.test', role: 'owner', businessId: oid().toString() });
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await Promise.all([PeriodModel, ReconciliationModel, RunModel, ExportModel, ActivityModel].map((m) => m.deleteMany({})));
  await ctx.queues.export.obliterate({ force: true });
});

/** Conciliación con corrida activa en el estado dado (o sin corrida). */
async function seedRec(runStatus: string | null = 'done') {
  const businessId = new Types.ObjectId(owner.businessId);
  const period = await PeriodModel.create({ businessId, key: `${2000 + ++seq}-11`, startsAt: new Date('2026-11-01T06:00:00Z'), endsAt: new Date('2026-12-01T06:00:00Z') });
  const rec = await ReconciliationModel.create({ businessId, periodId: period._id });
  if (runStatus) {
    const run = await RunModel.create({
      businessId, reconciliationId: rec._id, periodId: period._id, runNo: 1, status: runStatus,
      jobId: `match-${rec._id}-x`, importIds: [oid()], settingsSnapshot: {},
    });
    await ReconciliationModel.updateOne({ _id: rec._id }, { $set: { activeRunId: run._id } });
  }
  return { rec, period };
}

async function seedExport(over: Record<string, unknown> = {}) {
  const { rec, period } = await seedRec();
  const doc = await ExportModel.create({
    businessId: new Types.ObjectId(owner.businessId), reconciliationId: rec._id, runId: oid(), periodId: period._id,
    format: 'xlsx', status: 'done', sizeBytes: 5, expiresAt: new Date(Date.now() + 3_600_000), createdBy: new Types.ObjectId(owner.userId),
    ...over,
  });
  return doc;
}

describe('POST /reconciliations/:id/exports', () => {
  it('202, documento queued, job y Location; cualquier rol', async () => {
    const { rec } = await seedRec();
    const res = await api('post', `/reconciliations/${rec._id}/exports`, reviewer.cookie).send({ format: 'pdf' });
    expect(res.status).toBe(202);
    const { exportId, jobId } = res.body.data;
    expect(jobId).toBe(`export-${exportId}`);
    expect(res.headers.location).toBe(`/api/v1/jobs/${jobId}`);
    const doc = await ExportModel.findById(exportId).lean();
    expect(doc).toMatchObject({ status: 'queued', format: 'pdf' });
    expect(String(doc?.reconciliationId)).toBe(String(rec._id));
    expect(await ctx.queues.export.getJob(jobId)).toBeTruthy();
    expect(await ActivityModel.countDocuments({ action: 'export.create' })).toBe(1);
  });
  it('409 INVALID_STATE sin corrida activa done', async () => {
    for (const s of [null, 'running']) {
      await Promise.all([PeriodModel, ReconciliationModel, RunModel].map((m) => m.deleteMany({})));
      const { rec } = await seedRec(s);
      const res = await api('post', `/reconciliations/${rec._id}/exports`).send({ format: 'xlsx' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_STATE');
    }
  });
  it('404 de otro negocio y 400 con body inválido', async () => {
    const { rec } = await seedRec();
    expect((await api('post', `/reconciliations/${rec._id}/exports`, other.cookie).send({ format: 'xlsx' })).status).toBe(404);
    for (const body of [{}, { format: 'csv' }, { format: 'xlsx', extra: 1 }]) {
      expect((await api('post', `/reconciliations/${rec._id}/exports`).send(body)).status).toBe(400);
    }
  });
});

describe('límite de exportaciones por usuario', () => {
  it('por defecto son 20 por hora', () => {
    expect(testEnv().EXPORT_RATE_LIMIT_MAX).toBe(20);
  });
  it('429 al superar el cupo del usuario, sin afectar a otros usuarios del negocio', async () => {
    const app = createApp({
      env: { ...ctx.env, EXPORT_RATE_LIMIT_MAX: 2 }, logger: pino({ level: 'silent' }), redis: ctx.redis, queues: ctx.queues,
    });
    await ctx.redis.del(...(await ctx.redis.keys('cf:rl:export:*')), 'cf:rl:export:_');
    const { rec } = await seedRec();
    const post = (cookie: string) =>
      request(app).post(`/api/v1/reconciliations/${rec._id}/exports`).set('Cookie', cookie).set('Origin', TEST_ORIGIN).send({ format: 'xlsx' });
    expect((await post(owner.cookie)).status).toBe(202);
    expect((await post(owner.cookie)).status).not.toBe(429);
    const third = await post(owner.cookie);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    expect((await post(reviewer.cookie)).status).not.toBe(429);
    const ttl = await ctx.redis.pttl(`cf:rl:export:u:${owner.userId}`);
    expect(ttl).toBeGreaterThan(3_500_000);
    expect(ttl).toBeLessThanOrEqual(3_600_000);
  });
});

describe('GET /exports/:id', () => {
  it('devuelve el estado y 404 de otro negocio', async () => {
    const e = await seedExport();
    const res = await api('get', `/exports/${e._id}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: String(e._id), status: 'done', format: 'xlsx', sizeBytes: 5, reconciliationId: String(e.reconciliationId) });
    expect((await api('get', `/exports/${e._id}`, other.cookie)).status).toBe(404);
  });
});

describe('GET /exports/:id/download', () => {
  it('409 si no está done, 404 ajeno', async () => {
    const e = await seedExport({ status: 'processing' });
    expect((await api('get', `/exports/${e._id}/download`)).status).toBe(409);
    expect((await api('get', `/exports/${e._id}/download`, other.cookie)).status).toBe(404);
    expect((await api('get', `/exports/${oid()}/download`)).status).toBe(404);
  });
  it('410 si expired, expiresAt pasado o falta el archivo', async () => {
    const a = await seedExport({ status: 'expired' });
    const b = await seedExport({ expiresAt: new Date(Date.now() - 1000) });
    const c = await seedExport();
    for (const e of [a, b, c]) expect((await api('get', `/exports/${e._id}/download`)).status).toBe(410);
  });
  it('200 con el archivo y cabeceras', async () => {
    const e = await seedExport();
    const period = await PeriodModel.findById(e.periodId).lean();
    await writeFile(join(exportDir, `${e._id}.xlsx`), 'hello');
    const res = await api('get', `/exports/${e._id}/download`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="conciliacion-${period?.key}-${e._id}.xlsx"`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.toString()).toBe('hello');
  });
});

describe('GET /jobs/export-<id>', () => {
  it('resuelve el job con pertenencia; sin job en Redis, estado del documento', async () => {
    const e = await seedExport({ status: 'failed', failedReason: 'x' });
    const res = await api('get', `/jobs/export-${e._id}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: `export-${e._id}`, queue: 'export', state: 'failed', resourceId: String(e._id) });
    expect((await api('get', `/jobs/export-${e._id}`, other.cookie)).status).toBe(404);
    expect((await api('get', `/jobs/export-${oid()}`)).status).toBe(404);
  });
});
