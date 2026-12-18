import { randomBytes } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { runMatch } from '../../../workers/match/processor.js';
import { ActivityModel as ActivityModelM } from '../../activity/activity.model.js';
import { AlertModel as AlertModelM } from '../../alerts/alerts.model.js';
import { ImportModel as ImportModelM } from '../../imports/imports.model.js';
import { ReconciliationModel as ReconciliationM, RunModel as RunM, type RunDoc } from '../../reconciliations/reconciliations.model.js';
import { TransactionModel as TransactionModelM } from '../../transactions/transactions.model.js';
import { closePeriod } from '../periods.close.js';
import { PeriodModel as PeriodM } from '../periods.model.js';

type Loose = Model<{ _id: Types.ObjectId; [k: string]: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ActivityModel = ActivityModelM as unknown as Loose;
const AlertModel = AlertModelM as unknown as Loose;
const ImportModel = ImportModelM as unknown as Loose;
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
const post = (path: string, body: unknown, cookie = owner.cookie) =>
  request(ctx.app).post(`/api/v1${path}`).set('Cookie', cookie).set('Origin', TEST_ORIGIN).send(body as object);
const reopen = (id: string, body: unknown, cookie = owner.cookie) => post(`/periods/${id}/reopen`, body, cookie);
const reason = 'Faltó cargar un extracto';

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@ro.test', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'rev@ro.test', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@ro.test', role: 'owner', businessId: oid().toString() });
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await Promise.all([PeriodModel, ImportModel, ReconciliationModel, RunModel, AlertModel, ActivityModel, TransactionModel].map((m) => m.deleteMany({})));
});

/** 2026-11 abierto con corrida `done` y 3 pendientes con alerta; se cierra de verdad (arrastre a 2026-12). */
async function closedFixture() {
  const businessId = new Types.ObjectId(owner.businessId);
  const p = await PeriodModel.create({ businessId, key: '2026-11', startsAt: new Date('2026-11-01T06:00:00Z'), endsAt: new Date('2026-12-01T06:00:00Z'), status: 'open' });
  const imps = { bank: oid(), sales: oid() };
  for (const [source, _id] of Object.entries(imps)) await ImportModel.create({ _id, businessId, periodId: p._id, source, kind: 'file', status: 'done', fileHash: randomBytes(16) });
  const rec = await ReconciliationModel.create({ businessId, periodId: p._id, lastRunNo: 1 });
  const run = await RunModel.create({ businessId, reconciliationId: rec._id, periodId: p._id, runNo: 1, status: 'done', jobId: `j-${oid()}`, importIds: Object.values(imps), settingsSnapshot: {} });
  await ReconciliationModel.updateOne({ _id: rec._id }, { $set: { activeRunId: run._id } });
  const mk = async (source: 'bank' | 'sales', i: number) => {
    const t = await TransactionModel.create({
      businessId, periodId: p._id, importId: imps[source], source, rowNo: i, date: new Date('2026-11-20'), day: 20442, amountCents: 1000 * i, currency: 'GTQ',
      refRaw: `R${i}`, refText: `r${i}`, refSig: `r${i}`, refNums: [String(i)], channel: 'transfer', contentHash: randomBytes(16), rowHash: randomBytes(16),
    });
    await AlertModel.create({
      businessId, reconciliationId: rec._id, runId: run._id, periodId: p._id, alertKey: randomBytes(16), type: source === 'bank' ? 'pago_no_reportado' : 'venta_sin_cobro',
      severity: 'low', severityRank: 1, amountCents: 1, currency: 'GTQ', txIds: [t._id], day: 1, reason: { code: 'x', message: 'x' }, status: 'open',
    });
  };
  await mk('bank', 1);
  await mk('sales', 2);
  await mk('sales', 3);
  await PeriodModel.updateOne({ _id: p._id }, { $set: { status: 'closing', closedBy: new Types.ObjectId(owner.userId) } });
  await closePeriod(p._id, log);
  const target = await PeriodModel.findOne({ businessId, key: '2026-12' }).lean().orFail();
  const targetRec = await ReconciliationModel.create({ businessId, periodId: target._id, lastRunNo: 1 });
  return { p, target, targetRec, businessId };
}

describe('POST /periods/:id/reopen', () => {
  it('403 no-owner, 404 ajeno/inexistente, 400 motivo corto/extra/versión inválida, 409 si no está cerrado', async () => {
    const { p } = await closedFixture();
    const id = p._id.toString();
    expect((await reopen(id, { version: 3, reason }, reviewer.cookie)).status).toBe(403);
    expect((await reopen(id, { version: 3, reason }, other.cookie)).status).toBe(404);
    expect((await reopen(oid().toString(), { version: 3, reason })).status).toBe(404);
    expect((await reopen(id, { version: 3, reason: 'corto' })).status).toBe(400);
    expect((await reopen(id, { version: 3, reason: '   corto   ' })).status).toBe(400);
    expect((await reopen(id, { version: -1, reason })).status).toBe(400);
    expect((await reopen(id, { version: 3, reason, x: 1 })).status).toBe(400);
    expect((await request(ctx.app).post(`/api/v1/periods/${id}/reopen`).send({ version: 3, reason })).status).toBe(401);
    // período abierto → INVALID_STATE
    const open = await PeriodModel.create({ businessId: owner.businessId, key: '2027-03', startsAt: new Date(), endsAt: new Date(), status: 'open' });
    const r = await reopen(open._id.toString(), { version: 1, reason });
    expect([r.status, r.body.error.code]).toEqual([409, 'INVALID_STATE']);
    expect((await PeriodModel.findById(id).lean())?.status).toBe('closed');
  });

  it('409 CONFLICT con versión vieja; 409 si el siguiente está cerrado o en cierre o con corrida en curso', async () => {
    const { p, target, targetRec } = await closedFixture();
    const id = p._id.toString();
    const cur = (await PeriodModel.findById(id).lean().orFail()).version;
    expect((await reopen(id, { version: cur + 5, reason })).body.error.code).toBe('CONFLICT');

    for (const status of ['closed', 'closing']) {
      await PeriodModel.updateOne({ _id: target._id }, { $set: { status } });
      const r = await reopen(id, { version: cur, reason });
      expect([r.status, r.body.error.code]).toEqual([409, 'INVALID_STATE']);
    }
    await PeriodModel.updateOne({ _id: target._id }, { $set: { status: 'open' } });
    await RunModel.create({ businessId: owner.businessId, reconciliationId: targetRec._id, periodId: target._id, runNo: 1, status: 'running', jobId: `j-${oid()}`, importIds: [], settingsSnapshot: {} });
    const busy = await reopen(id, { version: cur, reason });
    expect([busy.status, busy.body.error.code]).toEqual([409, 'INVALID_STATE']);

    expect((await PeriodModel.findById(id).lean())?.status).toBe('closed');
    expect(await TransactionModel.countDocuments({ periodId: target._id })).toBe(3);
    expect(await ActivityModel.countDocuments({ action: 'period.reopen' })).toBe(0);
  });

  it('reabre: borra el arrastre del siguiente, marca la conciliación stale, registra activity; rerun limpia stale; cerrar de nuevo recrea el arrastre', async () => {
    const { p, target, targetRec, businessId } = await closedFixture();
    const id = p._id.toString();
    const closed = await PeriodModel.findById(id).lean().orFail();
    const before = await PeriodModel.findById(target._id).lean().orFail();
    expect(await TransactionModel.countDocuments({ periodId: target._id })).toBe(3);

    const res = await reopen(id, { version: closed.version, reason: `  ${reason}  ` });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id, status: 'open', version: closed.version + 1, reopenReason: reason });
    expect(res.body.data.carryover).toBeUndefined();
    expect(res.body.data.closedAt).toBeUndefined();

    const after = await PeriodModel.findById(id).lean().orFail();
    expect(after).toMatchObject({ status: 'open', writeSeq: closed.writeSeq + 1 });
    expect(after.carryover).toBeUndefined();
    expect(after.closedAt).toBeUndefined();
    expect(String(after.reopenedBy)).toBe(owner.userId);
    expect(after.reopenedAt).toBeTruthy();

    const tgt = await PeriodModel.findById(target._id).lean().orFail();
    expect(tgt.carriedIn).toBeUndefined();
    expect(tgt.writeSeq).toBe(before.writeSeq + 1);
    expect(await TransactionModel.countDocuments({ periodId: target._id })).toBe(0);
    expect(await ImportModel.countDocuments({ periodId: target._id, kind: 'carryover' })).toBe(0);
    // el período original conserva sus datos
    expect(await TransactionModel.countDocuments({ periodId: p._id })).toBe(3);

    const rec = await ReconciliationModel.findById(targetRec._id).lean().orFail();
    expect(rec.stale).toBe(true);
    const got = await request(ctx.app).get(`/api/v1/reconciliations/${targetRec._id}`).set('Cookie', owner.cookie);
    expect(got.body.data).toMatchObject({ stale: true });
    expect(got.body.data.staleReason).toContain('2026-11');
    const det = await request(ctx.app).get(`/api/v1/periods/${target._id}`).set('Cookie', owner.cookie);
    expect(det.body.data.counters.reconciliation).toMatchObject({ stale: true });

    const act = await ActivityModel.findOne({ action: 'period.reopen' }).lean().orFail();
    expect(act).toMatchObject({ reason, entityType: 'period' });
    expect(String(act.entityId)).toBe(id);
    expect(act.requestId).toBeTruthy();
    // ya está abierto: no se puede reabrir otra vez
    expect((await reopen(id, { version: closed.version + 1, reason })).body.error.code).toBe('INVALID_STATE');

    // rerun en el siguiente (con imports propios) → al publicar se limpia stale
    for (const source of ['bank', 'sales']) await ImportModel.create({ businessId, periodId: target._id, source, kind: 'file', status: 'done', fileHash: randomBytes(16) });
    const rr = await post(`/reconciliations/${targetRec._id}/rerun`, {});
    expect(rr.status).toBe(202);
    const run = await RunModel.findById(rr.body.data.runId).lean().orFail();
    await RunModel.updateOne({ _id: run._id }, { $set: { status: 'running' } });
    await runMatch(run as unknown as RunDoc);
    const rec2 = await ReconciliationModel.findById(targetRec._id).lean().orFail();
    expect(rec2.stale).toBe(false);
    expect(rec2.staleReason).toBeUndefined();

    // volver a cerrar recrea el arrastre sin chocar con uniq_carryover_per_source
    await PeriodModel.updateOne({ _id: p._id }, { $set: { status: 'closing' } });
    expect(await closePeriod(p._id, log)).toMatchObject({ status: 'closed', count: 3 });
    expect(await ImportModel.countDocuments({ periodId: target._id, kind: 'carryover' })).toBe(2);
    expect(await TransactionModel.countDocuments({ periodId: target._id })).toBe(3);
    const tgt2 = await PeriodModel.findById(target._id).lean().orFail();
    expect(tgt2.carriedIn).toMatchObject({ count: 3 });
    expect((await PeriodModel.findById(id).lean())?.status).toBe('closed');
  });
});
