import { randomBytes } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { runMaintenance } from '../../../workers/maintenance/processor.js';
import { ActivityModel as ActivityModelM } from '../../activity/activity.model.js';
import { AlertModel as AlertModelM } from '../../alerts/alerts.model.js';
import { ImportModel as ImportModelM } from '../../imports/imports.model.js';
import { MatchModel as MatchModelM } from '../../matches/matches.model.js';
import { ReconciliationModel as ReconciliationM, RunModel as RunM } from '../../reconciliations/reconciliations.model.js';
import { TemplateModel as TemplateModelM } from '../../templates/templates.model.js';
import { TransactionModel as TransactionModelM } from '../../transactions/transactions.model.js';
import { toBuffer } from '../../../lib/db/mongo.js';
import { hash16 } from '../../../lib/normalize/hash.js';
import { closePeriod } from '../periods.close.js';
import { PeriodModel as PeriodM } from '../periods.model.js';
import { DiskStorage } from '../../../lib/storage/index.js';

type Loose = Model<{ _id: Types.ObjectId; [k: string]: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ActivityModel = ActivityModelM as unknown as Loose;
const AlertModel = AlertModelM as unknown as Loose;
const ImportModel = ImportModelM as unknown as Loose;
const MatchModel = MatchModelM as unknown as Loose;
const TemplateModel = TemplateModelM as unknown as Loose;
const TransactionModel = TransactionModelM as unknown as Loose;
const ReconciliationModel = ReconciliationM as unknown as Loose;
const RunModel = RunM as unknown as Loose;
const PeriodModel = PeriodM as unknown as Loose;

let ctx: TestContext;
let owner: { cookie: string; businessId: string; userId: string };
let reviewer: { cookie: string };
let other: { cookie: string };
const log = pino({ level: 'silent' });
const oid = () => new Types.ObjectId();
const close = (id: string, body: unknown, cookie = owner.cookie) =>
  request(ctx.app).post(`/api/v1/periods/${id}/close`).set('Cookie', cookie).set('Origin', TEST_ORIGIN).send(body as object);

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@c.test', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'rev@c.test', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@c.test', role: 'owner', businessId: oid().toString() });
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await Promise.all([PeriodModel, ImportModel, ReconciliationModel, RunModel, AlertModel, MatchModel, ActivityModel, TransactionModel].map((m) => m.deleteMany({})));
  await ctx.queues.maintenance.obliterate({ force: true });
});

interface Fx {
  periodId: Types.ObjectId;
  recId: Types.ObjectId;
  runId: Types.ObjectId;
  txs: Types.ObjectId[];
}

/** Período 2026-11 abierto con corrida `done` y 5 txs; 3 con alerta pendiente abierta. */
async function fixture(runStatus: 'done' | 'queued' = 'done'): Promise<Fx> {
  const businessId = new Types.ObjectId(owner.businessId);
  const p = await PeriodModel.create({ businessId, key: '2026-11', startsAt: new Date('2026-11-01T06:00:00Z'), endsAt: new Date('2026-12-01T06:00:00Z'), status: 'open' });
  const imps = { bank: oid(), sales: oid() };
  for (const [source, _id] of Object.entries(imps)) await ImportModel.create({ _id, businessId, periodId: p._id, source, kind: 'file', status: 'done', fileHash: randomBytes(16) });
  const rec = await ReconciliationModel.create({ businessId, periodId: p._id, lastRunNo: 1 });
  const run = await RunModel.create({ businessId, reconciliationId: rec._id, periodId: p._id, runNo: 1, status: runStatus, jobId: `j-${oid()}`, importIds: Object.values(imps), settingsSnapshot: {} });
  if (runStatus === 'done') await ReconciliationModel.updateOne({ _id: rec._id }, { $set: { activeRunId: run._id } });
  const spec: ['bank' | 'sales', number][] = [['bank', 1], ['bank', 2], ['bank', 3], ['sales', 4], ['sales', 5]];
  const txs: Types.ObjectId[] = [];
  for (const [source, i] of spec) {
    const t = await TransactionModel.create({
      businessId, periodId: p._id, importId: imps[source], source, rowNo: i, date: new Date('2026-11-20'), day: 20442, amountCents: 1000 * i,
      currency: 'GTQ', refRaw: `R${i}`, refText: `r${i}`, refSig: `r${i}`, refNums: [String(i)], channel: 'transfer', description: `d${i}`,
      contentHash: randomBytes(16), rowHash: randomBytes(16), outOfPeriod: false,
    });
    txs.push(t._id);
  }
  const alert = (i: number, type: string, status = 'open') =>
    AlertModel.create({
      businessId, reconciliationId: rec._id, runId: run._id, periodId: p._id, alertKey: randomBytes(16), type, severity: 'medium', severityRank: 2,
      amountCents: 1, currency: 'GTQ', txIds: [txs[i]], day: 1, reason: { code: 'x', message: 'x' }, status,
    });
  await alert(0, 'pago_no_reportado'); // banco
  await alert(3, 'venta_sin_cobro'); // ventas
  await alert(4, 'pendiente_acreditacion'); // ventas
  await alert(1, 'monto_alterado'); // no se arrastra
  await alert(2, 'pago_no_reportado', 'dismissed'); // no se arrastra
  return { periodId: p._id, recId: rec._id, runId: run._id, txs };
}

describe('POST /periods/:id/close', () => {
  it('202 + fence + job en maintenance + activity; luego el cierre copia los pendientes y deja el original intacto', async () => {
    const fx = await fixture();
    const res = await close(fx.periodId.toString(), { version: 1 });
    expect(res.status).toBe(202);
    const jobId = `close-${fx.periodId}-v2`;
    expect(res.headers.location).toBe(`/api/v1/jobs/${jobId}`);
    expect(res.body.data).toMatchObject({ jobId, period: { status: 'closing', version: 2 } });
    const job = await ctx.queues.maintenance.getJob(jobId);
    expect(job?.data).toMatchObject({ task: 'closePeriod', periodId: fx.periodId.toString() });
    expect(await ActivityModel.countDocuments({ action: 'period.close' })).toBe(1);
    expect((await PeriodModel.findById(fx.periodId).lean())?.writeSeq).toBe(1);

    // GET /jobs mientras está `closing` (sin worker el job sigue en cola → waiting)
    const g1 = await request(ctx.app).get(`/api/v1/jobs/${jobId}`).set('Cookie', owner.cookie);
    expect(g1.status).toBe(200);
    expect(g1.body.data).toMatchObject({ id: jobId, queue: 'maintenance', resourceId: fx.periodId.toString() });
    expect((await request(ctx.app).get(`/api/v1/jobs/${jobId}`).set('Cookie', other.cookie)).status).toBe(404);

    const before = await TransactionModel.find({ periodId: fx.periodId }).sort({ rowNo: 1 }).lean();
    const out = await closePeriod(fx.periodId, log);
    expect(out).toMatchObject({ status: 'closed', count: 3 });

    const period = await PeriodModel.findById(fx.periodId).lean().orFail();
    const target = await PeriodModel.findOne({ businessId: owner.businessId, key: '2026-12' }).lean().orFail();
    expect(period.status).toBe('closed');
    expect(period.closedAt).toBeTruthy();
    expect(String(period.closedBy)).toBe(owner.userId);
    expect(period.carryover).toMatchObject({ count: 3 });
    expect(String(period.carryover?.toPeriodId)).toBe(target._id.toString());
    expect(target.status).toBe('open');
    expect(target.carriedIn).toMatchObject({ count: 3 });
    expect(String(target.carriedIn?.fromPeriodId)).toBe(fx.periodId.toString());

    const imps = await ImportModel.find({ periodId: target._id, kind: 'carryover' }).lean();
    expect(imps.map((i) => `${i.source}:${i.status}:${i.stats.rows}`).sort()).toEqual(['bank:done:1', 'sales:done:2']);
    expect(imps.every((i) => String(i.carriedFromPeriodId) === fx.periodId.toString())).toBe(true);
    expect(imps.map((i) => String(i._id)).sort()).toEqual((period.carryover?.importIds ?? []).map(String).sort());

    const copies = await TransactionModel.find({ periodId: target._id }).lean();
    expect(copies.map((c) => String(c.carriedFromTxId)).sort()).toEqual([fx.txs[0], fx.txs[3], fx.txs[4]].map(String).sort());
    for (const c of copies) {
      const orig = before.find((o) => o._id.equals(c.carriedFromTxId as Types.ObjectId));
      expect(c._id.equals(orig?._id as Types.ObjectId)).toBe(false);
      expect(c).toMatchObject({ source: orig?.source, amountCents: orig?.amountCents, day: orig?.day, refSig: orig?.refSig, description: orig?.description, rowNo: orig?.rowNo });
      expect(toBuffer(c.rowHash)?.equals(hash16(String(orig?._id)))).toBe(true);
      expect(imps.find((i) => i._id.equals(c.importId))?.source).toBe(c.source);
    }
    // El período cerrado queda intacto.
    const after = await TransactionModel.find({ periodId: fx.periodId }).sort({ rowNo: 1 }).lean();
    expect(after).toEqual(before);

    const g2 = await request(ctx.app).get(`/api/v1/jobs/${jobId}`).set('Cookie', owner.cookie);
    expect(g2.body.data).toMatchObject({ state: 'completed' });
  });

  it('idempotente: correrlo de nuevo, o reanudar tras copia parcial, no duplica', async () => {
    const fx = await fixture();
    expect((await close(fx.periodId.toString(), { version: 1 })).status).toBe(202);
    await closePeriod(fx.periodId, log);
    expect(await closePeriod(fx.periodId, log)).toMatchObject({ status: 'already-closed', count: 3 });
    const target = await PeriodModel.findOne({ key: '2026-12' }).lean().orFail();
    expect(await TransactionModel.countDocuments({ periodId: target._id })).toBe(3);

    // Simula un corte: período de vuelta a `closing`, sin carryover, y una copia perdida.
    await PeriodModel.updateOne({ _id: fx.periodId }, { $set: { status: 'closing' }, $unset: { carryover: 1, closedAt: 1 } });
    await PeriodModel.updateOne({ _id: target._id }, { $unset: { carriedIn: 1 } });
    await TransactionModel.deleteOne({ periodId: target._id, source: 'bank' });
    await ImportModel.updateMany({ periodId: target._id }, { $set: { status: 'processing' } });
    expect(await closePeriod(fx.periodId, log)).toMatchObject({ status: 'closed', count: 3 });
    expect(await TransactionModel.countDocuments({ periodId: target._id })).toBe(3);
    expect(await ImportModel.countDocuments({ periodId: target._id, kind: 'carryover' })).toBe(2);
    expect((await PeriodModel.findById(target._id).lean())?.carriedIn).toMatchObject({ count: 3 });
  });

  it('falla y deja `closing` si el período destino no está abierto', async () => {
    const fx = await fixture();
    await close(fx.periodId.toString(), { version: 1 });
    await PeriodModel.create({ businessId: owner.businessId, key: '2026-12', startsAt: new Date(), endsAt: new Date(), status: 'closed' });
    await expect(closePeriod(fx.periodId, log)).rejects.toThrow(/destino/);
    expect((await PeriodModel.findById(fx.periodId).lean())?.status).toBe('closing');
    expect(await TransactionModel.countDocuments({})).toBe(5);
  });

  it('409: versión vieja, sin corrida done, corrida en curso, ya cerrado/closing; 404; 400; 403; 401', async () => {
    const fx = await fixture();
    const id = fx.periodId.toString();
    expect((await close(id, { version: 7 })).body.error.code).toBe('CONFLICT');
    expect((await close(id, { version: 1, extra: 1 })).status).toBe(400);
    expect((await close(id, { version: '1' })).status).toBe(400);
    expect((await close(id, { version: 1 }, reviewer.cookie)).status).toBe(403);
    expect((await close(id, { version: 1 }, other.cookie)).status).toBe(404);
    expect((await close(oid().toString(), { version: 1 })).status).toBe(404);
    expect((await request(ctx.app).post(`/api/v1/periods/${id}/close`).send({ version: 1 })).status).toBe(401);
    expect((await PeriodModel.findById(id).lean())?.status).toBe('open'); // nada de lo anterior hizo fence

    // corrida en curso además de la activa
    await RunModel.create({ businessId: owner.businessId, reconciliationId: fx.recId, periodId: id, runNo: 2, status: 'running', jobId: `j-${oid()}`, importIds: [], settingsSnapshot: {} });
    const busy = await close(id, { version: 1 });
    expect([busy.status, busy.body.error.code]).toEqual([409, 'INVALID_STATE']);
    await RunModel.deleteOne({ runNo: 2 });

    // sin corrida activa done
    await ReconciliationModel.updateOne({ _id: fx.recId }, { $set: { activeRunId: null } });
    expect((await close(id, { version: 1 })).body.error.code).toBe('INVALID_STATE');
    await ReconciliationModel.updateOne({ _id: fx.recId }, { $set: { activeRunId: fx.runId } });

    expect((await close(id, { version: 1 })).status).toBe(202);
    const again = await close(id, { version: 2 });
    expect([again.status, again.body.error.code]).toEqual([409, 'PERIOD_CLOSED']);
  });

  it('con el período en `closing`: PATCH de match y nuevos imports → 409 PERIOD_CLOSED', async () => {
    const fx = await fixture();
    const m = await MatchModel.create({
      businessId: owner.businessId, reconciliationId: fx.recId, runId: fx.runId, periodId: fx.periodId, pairKey: randomBytes(16), kind: '1:1', pass: 'P4',
      status: 'suggested', score: 70, breakdown: {}, bankTxIds: [fx.txs[0]], salesTxIds: [fx.txs[3]], bankAmountCents: 1000, salesAmountCents: 1000,
      expectedCents: 1000, diffCents: 0, currency: 'GTQ', dayMin: 1, dayDiff: 0, version: 0,
    });
    await close(fx.periodId.toString(), { version: 1 });
    const patch = await request(ctx.app).patch(`/api/v1/matches/${m._id}`).set('Cookie', owner.cookie).set('Origin', TEST_ORIGIN).send({ action: 'confirm', version: 0 });
    expect([patch.status, patch.body.error.code]).toEqual([409, 'PERIOD_CLOSED']);

    const tpl = await TemplateModel.findOne({ scope: 'system', source: 'bank', fileType: 'csv' }).lean().orFail();
    const up = await request(ctx.app)
      .post('/api/v1/imports')
      .set('Cookie', owner.cookie)
      .field('source', 'bank')
      .field('templateId', tpl._id.toString())
      .field('periodId', fx.periodId.toString())
      .attach('file', Buffer.from('fecha,desc\n01/11/2026,x\n'), { filename: 'b.csv', contentType: 'text/csv' });
    expect([up.status, up.body.error.code]).toEqual([409, 'PERIOD_CLOSED']);
  });
});

describe('GET /jobs/close-… y barrido', () => {
  it('sin job en Redis: closed → completed, closing → active; open o ajeno → 404; id mal formado → 400', async () => {
    const fx = await fixture();
    const id = fx.periodId.toString();
    const jobId = `close-${id}-v2`;
    const get = (j: string, cookie = owner.cookie) => request(ctx.app).get(`/api/v1/jobs/${j}`).set('Cookie', cookie);
    expect((await get(jobId)).status).toBe(404); // abierto
    await PeriodModel.updateOne({ _id: id }, { $set: { status: 'closing', version: 2 } });
    expect((await get(jobId)).body.data).toMatchObject({ state: 'active', progress: { phase: 'closing' } });
    await PeriodModel.updateOne({ _id: id }, { $set: { status: 'closed', closedAt: new Date() } });
    expect((await get(jobId)).body.data).toMatchObject({ state: 'completed' });
    expect((await get(jobId, other.cookie)).status).toBe(404);
    expect((await get(`close-${id}`)).status).toBe(400);
  });

  it('el barrido reencola un `closing` atascado (>15 min, sin job vivo) con el jobId de su versión', async () => {
    const fx = await fixture();
    const id = fx.periodId.toString();
    await close(id, { version: 1 });
    const jobId = `close-${id}-v2`;
    const deps = { log, uploads: new DiskStorage(ctx.uploadDir), normalizeQueue: ctx.queues.normalize, maintenanceQueue: ctx.queues.maintenance, orphanHours: 24, staleHours: 24 };
    // reciente: no se toca
    expect((await runMaintenance(deps)).closesRequeued).toBe(0);
    // atascado pero con job vivo (waiting): tampoco
    const later = () => Date.now() + 20 * 60_000;
    expect((await runMaintenance({ ...deps, now: later })).closesRequeued).toBe(0);
    // job perdido: se reencola
    await (await ctx.queues.maintenance.getJob(jobId))?.remove();
    expect((await runMaintenance({ ...deps, now: later })).closesRequeued).toBe(1);
    expect((await ctx.queues.maintenance.getJob(jobId))?.data).toMatchObject({ task: 'closePeriod', periodId: id });
  });
});
