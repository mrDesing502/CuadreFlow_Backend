import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { ActivityModel } from '../../activity/activity.model.js';
import { AlertModel } from '../../alerts/alerts.model.js';
import { ImportModel } from '../../imports/imports.model.js';
import { MatchModel } from '../../matches/matches.model.js';
import { ReconciliationModel, RunModel } from '../../reconciliations/reconciliations.model.js';
import { PeriodModel } from '../periods.model.js';

let ctx: TestContext;
let owner: { cookie: string; businessId: string };
let reviewer: { cookie: string };
let other: { cookie: string; businessId: string };

const oid = () => new Types.ObjectId();
const get = (path: string, cookie = owner.cookie) => request(ctx.app).get(`/api/v1${path}`).set('Cookie', cookie);
const post = (body: unknown, cookie = owner.cookie) => request(ctx.app).post('/api/v1/periods').set('Cookie', cookie).send(body as object);

beforeAll(async () => {
  ctx = await setupTestApp();
  owner = await createAndLogin(ctx.app, { email: 'dueno@p.test', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'rev@p.test', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@p.test', role: 'owner', businessId: new Types.ObjectId().toString() });
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await PeriodModel.deleteMany({});
  await ImportModel.deleteMany({});
  await ReconciliationModel.deleteMany({});
  await RunModel.deleteMany({});
  await AlertModel.deleteMany({});
  await MatchModel.deleteMany({});
  await ActivityModel.deleteMany({});
});

describe('POST /periods', () => {
  it('201 crea abierto con límites de Guatemala y registra activity; 409 si existe; cualquier rol', async () => {
    const res = await post({ key: '2026-12' }, reviewer.cookie);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ key: '2026-12', status: 'open', version: 1, startsAt: '2026-12-01T06:00:00.000Z', endsAt: '2027-01-01T06:00:00.000Z' });
    expect(await ActivityModel.countDocuments({ action: 'period.create' })).toBe(1);
    const dup = await post({ key: '2026-12' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CONFLICT');
    expect(await PeriodModel.countDocuments({})).toBe(1);
    // otro negocio puede tener la misma key
    expect((await post({ key: '2026-12' }, other.cookie)).status).toBe(201);
  });

  it('400 con key inválido o campos extra', async () => {
    for (const body of [{ key: '2026-13' }, { key: '26-01' }, { key: 5 }, {}, { key: '2026-01', extra: 1 }]) {
      expect((await post(body)).status).toBe(400);
    }
  });

  it('401 sin sesión', async () => {
    expect((await request(ctx.app).post('/api/v1/periods').send({ key: '2026-01' })).status).toBe(401);
    expect((await request(ctx.app).get('/api/v1/periods')).status).toBe(401);
  });
});

describe('GET /periods', () => {
  it('ordena por key desc, pagina por cursor y filtra por status', async () => {
    const mk = (key: string, status: 'open' | 'closed') =>
      PeriodModel.create({ businessId: owner.businessId, key, status, startsAt: new Date(), endsAt: new Date() });
    await mk('2026-01', 'closed');
    await mk('2026-02', 'closed');
    await mk('2026-03', 'open');
    await mk('2026-04', 'open');
    await mk('2026-05', 'open');
    await PeriodModel.create({ businessId: other.businessId, key: '2030-01', startsAt: new Date(), endsAt: new Date() });

    const p1 = await get('/periods?limit=2');
    expect(p1.status).toBe(200);
    expect(p1.body.data.items.map((i: { key: string }) => i.key)).toEqual(['2026-05', '2026-04']);
    const p2 = await get(`/periods?limit=2&cursor=${p1.body.data.nextCursor}`);
    expect(p2.body.data.items.map((i: { key: string }) => i.key)).toEqual(['2026-03', '2026-02']);
    const p3 = await get(`/periods?limit=2&cursor=${p2.body.data.nextCursor}`);
    expect(p3.body.data.items.map((i: { key: string }) => i.key)).toEqual(['2026-01']);
    expect(p3.body.data.nextCursor).toBeNull();

    const closed = await get('/periods?status=closed');
    expect(closed.body.data.items.map((i: { key: string }) => i.key)).toEqual(['2026-02', '2026-01']);
    expect((await get('/periods?status=raro')).status).toBe(400);
    expect((await get('/periods?limit=101')).status).toBe(400);
    expect((await get('/periods?cursor=zzz')).status).toBe(400);
  });

  it('incluye closedAt, carryover y carriedIn cuando existen', async () => {
    const to = oid();
    const imp = oid();
    await PeriodModel.create({
      businessId: owner.businessId, key: '2026-06', status: 'closed', startsAt: new Date(), endsAt: new Date(),
      closedAt: new Date('2026-07-02T00:00:00Z'), carryover: { toPeriodId: to, importIds: [imp], count: 3 },
    });
    const [item] = (await get('/periods')).body.data.items;
    expect(item.closedAt).toBe('2026-07-02T00:00:00.000Z');
    expect(item.carryover).toEqual({ toPeriodId: to.toString(), importIds: [imp.toString()], count: 3 });
    expect(item.carriedIn).toBeUndefined();
  });
});

describe('GET /periods/:id', () => {
  it('sin conciliación: contadores de imports y resto vacío', async () => {
    const p = await PeriodModel.create({ businessId: owner.businessId, key: '2026-08', startsAt: new Date(), endsAt: new Date() });
    await ImportModel.create({ businessId: owner.businessId, periodId: p._id, source: 'bank', status: 'done', fileHash: Buffer.from(oid().toHexString()) });
    const res = await get(`/periods/${p._id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.counters).toEqual({ imports: { bank: { done: 1 } }, reconciliation: null, alerts: {}, alertsBySeverity: {}, reconciledCents: {}, matches: {} });
  });

  it('con conciliación: corrida activa, en curso, alertas abiertas por tipo y matches por estado', async () => {
    const biz = owner.businessId;
    const bizId = new Types.ObjectId(biz);
    const p = await PeriodModel.create({ businessId: biz, key: '2026-09', startsAt: new Date(), endsAt: new Date() });
    const otherP = await PeriodModel.create({ businessId: biz, key: '2026-10', startsAt: new Date(), endsAt: new Date() });
    await ImportModel.create([
      { businessId: biz, periodId: p._id, source: 'bank', status: 'done', fileHash: Buffer.from(oid().toHexString()) },
      { businessId: biz, periodId: p._id, source: 'bank', status: 'failed', fileHash: Buffer.from(oid().toHexString()) },
      { businessId: biz, periodId: p._id, source: 'sales', status: 'done', fileHash: Buffer.from(oid().toHexString()) },
      { businessId: biz, periodId: otherP._id, source: 'sales', status: 'done', fileHash: Buffer.from(oid().toHexString()) },
    ]);
    const recId = oid();
    const done = await RunModel.create({
      businessId: biz, reconciliationId: recId, periodId: p._id, runNo: 1, status: 'done', jobId: 'match-a', importIds: [], settingsSnapshot: {},
    });
    await RunModel.create({
      businessId: biz, reconciliationId: recId, periodId: p._id, runNo: 2, status: 'running', jobId: 'match-b', importIds: [], settingsSnapshot: {},
    });
    await ReconciliationModel.create({ _id: recId, businessId: biz, periodId: p._id, activeRunId: done._id, lastRunNo: 2 });

    const alert = (type: string, status: string, runId = done._id) => ({
      businessId: bizId, reconciliationId: recId, runId, periodId: p._id, alertKey: Buffer.from(oid().toString()), type, severity: 'high', severityRank: 3,
      amountCents: 100, currency: 'GTQ', txIds: [oid()], day: 1, reason: { code: 'x', message: 'x' }, status,
    });
    await AlertModel.collection.insertMany(
      [alert('pago_no_reportado', 'open'), alert('pago_no_reportado', 'open'), alert('venta_sin_cobro', 'open'), alert('venta_sin_cobro', 'dismissed'), alert('venta_sin_cobro', 'open', oid())],
    );
    const match = (status: string, runId = done._id) => ({
      businessId: bizId, reconciliationId: recId, runId, periodId: p._id, pairKey: Buffer.from(oid().toString()), kind: '1:1', pass: 'P1', status, score: 90,
      breakdown: {}, bankTxIds: [oid()], salesTxIds: [oid()], bankAmountCents: 1, salesAmountCents: 1, expectedCents: 1, diffCents: 0, currency: 'GTQ',
    });
    await MatchModel.collection.insertMany([match('auto'), match('auto'), match('suggested'), match('confirmed', oid())]);

    const res = await get(`/periods/${p._id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.counters).toEqual({
      imports: { bank: { done: 1, failed: 1 }, sales: { done: 1 } },
      reconciliation: { id: recId.toString(), activeRunId: done._id.toString(), activeRunStatus: 'done', runInProgress: true, stale: false, staleReason: null },
      alerts: { pago_no_reportado: 2, venta_sin_cobro: 1 },
      alertsBySeverity: { high: 3 },
      reconciledCents: { GTQ: 2 },
      matches: { auto: 2, suggested: 1 },
    });
  });

  it('404 si es de otro negocio o no existe; 400 con id inválido', async () => {
    const p = await PeriodModel.create({ businessId: owner.businessId, key: '2026-11', startsAt: new Date(), endsAt: new Date() });
    expect((await get(`/periods/${p._id}`, other.cookie)).status).toBe(404);
    expect((await get(`/periods/${oid()}`)).status).toBe(404);
    expect((await get('/periods/abc')).status).toBe(400);
    expect((await get(`/periods/${p._id}`, reviewer.cookie)).status).toBe(200);
  });
});
