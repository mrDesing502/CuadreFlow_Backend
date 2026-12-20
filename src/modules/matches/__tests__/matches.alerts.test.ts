import { randomBytes } from 'node:crypto';
import mongoose, { Types, type Model } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { AlertModel as AlertM } from '../../alerts/alerts.model.js';
import { closePeriod } from '../../periods/periods.close.js';
import { PeriodModel as PeriodM } from '../../periods/periods.model.js';
import { ReconciliationModel as RecM, RunModel as RunM } from '../../reconciliations/reconciliations.model.js';
import { TransactionModel as TxM } from '../../transactions/transactions.model.js';
import { MatchModel as MatchM } from '../matches.model.js';

type Loose = Model<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const AlertModel = AlertM as unknown as Loose;
const MatchModel = MatchM as unknown as Loose;
const ReconciliationModel = RecM as unknown as Loose;
const RunModel = RunM as unknown as Loose;
const TransactionModel = TxM as unknown as Loose;
const PeriodModel = PeriodM as unknown as Loose;

let ctx: TestContext;
let owner: { cookie: string; businessId: string };

const oid = () => new Types.ObjectId();
const idOf = (d: unknown) => (d as { _id: Types.ObjectId })._id;
const call = (method: 'patch' | 'post', url: string, body: unknown) =>
  request(ctx.app)[method](`/api/v1${url}`).set('Cookie', owner.cookie).set('Origin', TEST_ORIGIN).send(body as object);

let n = 0;
let pk = 0;
async function seed() {
  const b = new Types.ObjectId(owner.businessId);
  const periodId = idOf(await PeriodModel.create({ businessId: b, key: `${2100 + ++pk}-03`, startsAt: new Date(), endsAt: new Date(), status: 'open', writeSeq: 0 }));
  const rec = idOf(await ReconciliationModel.create({ businessId: b, periodId, lastRunNo: 1 }));
  const importId = oid();
  const runId = idOf(await RunModel.create({ businessId: b, reconciliationId: rec, periodId, runNo: 1, status: 'done', jobId: `j-${oid()}`, importIds: [importId], settingsSnapshot: {} }));
  await ReconciliationModel.updateOne({ _id: rec }, { $set: { activeRunId: runId } });
  const tx = async (source: 'bank' | 'sales', amountCents: number) =>
    idOf(await TransactionModel.create({
      businessId: b, periodId, importId, source, rowNo: ++n, date: new Date(), day: 20000, amountCents, currency: 'GTQ',
      refRaw: `R${n}`, refText: `r${n}`, refSig: `r${n}`, refNums: [], channel: 'transfer', contentHash: randomBytes(16), rowHash: randomBytes(16),
    }));
  const alert = async (txIds: Types.ObjectId[], type: string, status = 'open') =>
    idOf(await AlertModel.create({
      businessId: b, reconciliationId: rec, runId, periodId, alertKey: randomBytes(16), type, severity: 'medium', severityRank: 2,
      amountCents: 1000, currency: 'GTQ', txIds, day: 1, reason: { code: 'x', message: 'x' }, status,
    }));
  return { b, periodId, recId: rec.toString(), runId, importId, tx, alert };
}
type Seed = Awaited<ReturnType<typeof seed>>;

async function matchOf(s: Seed, bank: Types.ObjectId[], sales: Types.ObjectId[], over: Record<string, unknown> = {}) {
  return idOf(await MatchModel.create({
    businessId: s.b, reconciliationId: new Types.ObjectId(s.recId), runId: s.runId, periodId: s.periodId, pairKey: randomBytes(16),
    kind: '1:1', pass: 'P4', status: 'suggested', score: 70, breakdown: { reference: { s: 0.9 } }, bankTxIds: bank, salesTxIds: sales,
    bankAmountCents: 1000, salesAmountCents: 1000, expectedCents: 1000, diffCents: 0, currency: 'GTQ', dayMin: 20000, dayDiff: 0, version: 0, ...over,
  })).toString();
}
const statusOf = async (id: Types.ObjectId) => {
  const a = await AlertModel.findById(id).lean().orFail();
  return { status: a.status as string, resolvedAt: a.resolvedAt as Date | undefined, version: a.version as number };
};

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@al.test', role: 'owner' });
});
afterAll(async () => {
  await ctx.close();
});

describe('coherencia de alertas con la revisión', () => {
  it('manual resuelve las alertas pendientes de sus transacciones (y solo de tipos de arrastre abiertos)', async () => {
    const s = await seed();
    const b = await s.tx('bank', 1000);
    const v = await s.tx('sales', 1000);
    const other = await s.tx('sales', 5);
    const aBank = await s.alert([b], 'pago_no_reportado');
    const aSales = await s.alert([v], 'venta_sin_cobro');
    const aOther = await s.alert([other], 'venta_sin_cobro');
    const aNoCarry = await s.alert([b], 'monto_alterado');
    const aDismissed = await s.alert([v], 'venta_sin_cobro', 'dismissed');
    const res = await call('post', `/reconciliations/${s.recId}/matches`, { bankTxIds: [b.toString()], salesTxIds: [v.toString()] });
    expect(res.status).toBe(201);
    for (const id of [aBank, aSales]) {
      const st = await statusOf(id);
      expect(st.status).toBe('resolved');
      expect(st.resolvedAt).toBeTruthy();
      expect(st.version).toBe(1);
    }
    expect((await statusOf(aOther)).status).toBe('open');
    expect((await statusOf(aNoCarry)).status).toBe('open');
    expect((await statusOf(aDismissed)).status).toBe('dismissed');
  });

  it('reject reabre las resueltas (sin resolvedAt) y no toca las descartadas', async () => {
    const s = await seed();
    const b = await s.tx('bank', 1000);
    const v = await s.tx('sales', 1000);
    const a1 = await s.alert([b], 'pago_no_reportado');
    const aDismissed = await s.alert([v], 'venta_sin_cobro', 'dismissed');
    const created = await call('post', `/reconciliations/${s.recId}/matches`, { bankTxIds: [b.toString()], salesTxIds: [v.toString()] });
    expect((await statusOf(a1)).status).toBe('resolved');
    const rej = await call('patch', `/matches/${created.body.data.id as string}`, { action: 'reject', version: created.body.data.version });
    expect(rej.status).toBe(200);
    const st = await statusOf(a1);
    expect(st).toMatchObject({ status: 'open', version: 2 });
    expect(st.resolvedAt).toBeUndefined();
    expect((await statusOf(aDismissed)).status).toBe('dismissed');
  });

  it('rematch reabre las del match viejo y resuelve las del nuevo', async () => {
    const s = await seed();
    const b1 = await s.tx('bank', 1000);
    const v1 = await s.tx('sales', 1000);
    const b2 = await s.tx('bank', 2000);
    const v2 = await s.tx('sales', 2000);
    const old = await matchOf(s, [b1], [v1]);
    // Las alertas de b1 y v1 se resolvieron al emparejarlas; las de b2/v2 siguen abiertas.
    const aOld = await s.alert([b1], 'pago_no_reportado', 'resolved');
    const aNew = await s.alert([b2], 'pago_no_reportado');
    const aNewSales = await s.alert([v2], 'venta_sin_cobro');
    const res = await call('patch', `/matches/${old}`, { action: 'rematch', bankTxIds: [b2.toString()], salesTxIds: [v2.toString()], version: 0 });
    expect(res.status).toBe(200);
    expect((await statusOf(aOld)).status).toBe('open');
    expect((await statusOf(aNew)).status).toBe('resolved');
    expect((await statusOf(aNewSales)).status).toBe('resolved');
  });

  it('rematch: una alerta con transacciones de ambos matches queda resuelta (reabre y luego resuelve)', async () => {
    const s = await seed();
    const b1 = await s.tx('bank', 1000);
    const v1 = await s.tx('sales', 1000);
    const v2 = await s.tx('sales', 1000);
    const old = await matchOf(s, [b1], [v1]);
    const shared = await s.alert([b1, v2], 'pago_no_reportado', 'resolved');
    const res = await call('patch', `/matches/${old}`, { action: 'rematch', bankTxIds: [b1.toString()], salesTxIds: [v2.toString()], version: 0 });
    expect(res.status).toBe(200);
    expect((await statusOf(shared)).status).toBe('resolved');
  });

  it('un match fallido (409) no deja alertas resueltas', async () => {
    const s = await seed();
    const b = await s.tx('bank', 1000);
    const v = await s.tx('sales', 1000);
    await matchOf(s, [b], [v], { status: 'auto', pass: 'P1' });
    const a = await s.alert([b], 'pago_no_reportado');
    const res = await call('post', `/reconciliations/${s.recId}/matches`, { bankTxIds: [b.toString()], salesTxIds: [(await s.tx('sales', 1000)).toString()] });
    expect(res.status).toBe(409);
    expect((await statusOf(a)).status).toBe('open');
  });

  it('tras un match manual el cierre no arrastra esas transacciones', async () => {
    const s = await seed();
    const b = await s.tx('bank', 1000);
    const v = await s.tx('sales', 1000);
    const pendingBank = await s.tx('bank', 77);
    await s.alert([b], 'pago_no_reportado');
    await s.alert([v], 'venta_sin_cobro');
    await s.alert([pendingBank], 'pago_no_reportado');
    expect((await call('post', `/reconciliations/${s.recId}/matches`, { bankTxIds: [b.toString()], salesTxIds: [v.toString()] })).status).toBe(201);
    await PeriodModel.updateOne({ _id: s.periodId }, { $set: { status: 'closing' } });
    const out = await closePeriod(s.periodId);
    expect(out).toMatchObject({ status: 'closed', count: 1 });
    const copied = await TransactionModel.find({ periodId: new Types.ObjectId(out.toPeriodId) }).lean();
    expect(copied.map((t) => String(t.carriedFromTxId))).toEqual([pendingBank.toString()]);
  });

  describe('transacciones liberadas que nunca tuvieron alerta', () => {
    const alertsFor = (s: Seed) => AlertModel.find({ runId: s.runId }).sort({ type: 1 }).lean();
    /** Movimientos con fecha a mitad del período sembrado. */
    const inPeriod = async (s: Seed, ids: Types.ObjectId[], over: Record<string, unknown> = {}) => {
      const p = await PeriodModel.findById(s.periodId).lean().orFail();
      const day = Date.parse(`${p.key as string}-10T00:00:00Z`) / 86_400_000;
      await TransactionModel.updateMany({ _id: mongoose.trusted({ $in: ids }) }, { $set: { day, ...over } });
    };

    it('reject de un sugerido crea sus alertas y el cierre las arrastra', async () => {
      const s = await seed();
      const b = await s.tx('bank', 1000);
      const v = await s.tx('sales', 1000);
      await inPeriod(s, [b, v]);
      const id = await matchOf(s, [b], [v]);
      expect((await call('patch', `/matches/${id}`, { action: 'reject', version: 0 })).status).toBe(200);
      const alerts = await alertsFor(s);
      expect(alerts.map((a) => [a.type, a.status, String(a.txIds[0])])).toEqual([
        ['pago_no_reportado', 'open', b.toString()],
        ['venta_sin_cobro', 'open', v.toString()],
      ]);
      expect(alerts[0]?.reason.message).toContain('sin venta registrada');

      await PeriodModel.updateOne({ _id: s.periodId }, { $set: { status: 'closing' } });
      expect(await closePeriod(s.periodId)).toMatchObject({ status: 'closed', count: 2 });
    });

    it('no duplica una alerta descartada ni alerta por cargos bancarios o duplicados', async () => {
      const s = await seed();
      const charge = await s.tx('bank', -500);
      const dup = await s.tx('bank', 1000);
      const v = await s.tx('sales', 1000);
      await inPeriod(s, [charge, dup, v]);
      await TransactionModel.updateOne({ _id: dup }, { $set: { dup: { inFile: true } } });
      await s.alert([v], 'venta_sin_cobro', 'dismissed');
      const id = await matchOf(s, [charge, dup], [v], { kind: 'N:1' });
      expect((await call('patch', `/matches/${id}`, { action: 'reject', version: 0 })).status).toBe(200);
      expect((await alertsFor(s)).map((a) => [a.type, a.status])).toEqual([['venta_sin_cobro', 'dismissed']]);
    });

    it('reject resuelve la alerta ligada al match', async () => {
      const s = await seed();
      const b = await s.tx('bank', 1000);
      const v = await s.tx('sales', 1200);
      const id = await matchOf(s, [b], [v]);
      const linked = await s.alert([b, v], 'monto_alterado');
      await AlertModel.updateOne({ _id: linked }, { $set: { matchId: new Types.ObjectId(id) } });
      expect((await call('patch', `/matches/${id}`, { action: 'reject', version: 0 })).status).toBe(200);
      expect((await statusOf(linked)).status).toBe('resolved');
    });

    it('rematch deja abierta solo la de la transacción que quedó fuera', async () => {
      const s = await seed();
      const b = await s.tx('bank', 1000);
      const v1 = await s.tx('sales', 1000);
      const v2 = await s.tx('sales', 1000);
      await inPeriod(s, [b, v1, v2]);
      const id = await matchOf(s, [b], [v1]);
      const res = await call('patch', `/matches/${id}`, { action: 'rematch', bankTxIds: [b.toString()], salesTxIds: [v2.toString()], version: 0 });
      expect(res.status).toBe(200);
      const open = (await alertsFor(s)).filter((a) => a.status === 'open');
      expect(open.map((a) => String(a.txIds[0]))).toEqual([v1.toString()]);
    });
  });
});
