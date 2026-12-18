import { randomBytes } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { ymdToDay } from '../../../lib/normalize/dates.js';
import { runMatch } from '../../../workers/match/processor.js';
import { AlertModel as AlertModelM } from '../../alerts/alerts.model.js';
import { ImportModel as ImportModelM } from '../../imports/imports.model.js';
import { MatchModel as MatchModelM } from '../../matches/matches.model.js';
import { ReconciliationModel as ReconciliationM, RunModel as RunM, type RunDoc } from '../../reconciliations/reconciliations.model.js';
import { TransactionModel as TransactionModelM } from '../../transactions/transactions.model.js';
import { closePeriod } from '../periods.close.js';
import { PeriodModel as PeriodM } from '../periods.model.js';

type Loose = Model<{ _id: Types.ObjectId; [k: string]: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
const AlertModel = AlertModelM as unknown as Loose;
const ImportModel = ImportModelM as unknown as Loose;
const MatchModel = MatchModelM as unknown as Loose;
const TransactionModel = TransactionModelM as unknown as Loose;
const ReconciliationModel = ReconciliationM as unknown as Loose;
const RunModel = RunM as unknown as Loose;
const PeriodModel = PeriodM as unknown as Loose;

let ctx: TestContext;
let owner: { cookie: string; businessId: string; userId: string };
const log = pino({ level: 'silent' });

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@co.test', role: 'owner' });
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await Promise.all([PeriodModel, ImportModel, ReconciliationModel, RunModel, AlertModel, MatchModel, TransactionModel].map((m) => m.deleteMany({})));
});

describe('arrastre de pendientes a la conciliación del período siguiente', () => {
  it('incluye los imports carryover por defecto y empareja la venta arrastrada con el cobro del mes nuevo', async () => {
    const businessId = new Types.ObjectId(owner.businessId);
    const p = await PeriodModel.create({ businessId, key: '2026-11', startsAt: new Date('2026-11-01T06:00:00Z'), endsAt: new Date('2026-12-01T06:00:00Z'), status: 'open' });
    const imps = { bank: new Types.ObjectId(), sales: new Types.ObjectId() };
    for (const [source, _id] of Object.entries(imps)) await ImportModel.create({ _id, businessId, periodId: p._id, source, kind: 'file', status: 'done', fileHash: randomBytes(16) });
    const rec = await ReconciliationModel.create({ businessId, periodId: p._id, lastRunNo: 1 });
    const run = await RunModel.create({ businessId, reconciliationId: rec._id, periodId: p._id, runNo: 1, status: 'done', jobId: `j-${new Types.ObjectId()}`, importIds: Object.values(imps), settingsSnapshot: {} });
    await ReconciliationModel.updateOne({ _id: rec._id }, { $set: { activeRunId: run._id } });

    const mkTx = async (periodId: Types.ObjectId, importId: Types.ObjectId, source: 'bank' | 'sales', day: number, amountCents: number, text: string, rowNo: number) =>
      TransactionModel.create({
        businessId, periodId, importId, source, rowNo, date: new Date(day * 86_400_000), day, amountCents, currency: 'GTQ', refRaw: text, refText: text.toLowerCase(),
        refSig: text.toLowerCase(), refNums: [text.replace(/\D/g, '')], channel: 'transfer', description: text, contentHash: randomBytes(16), rowHash: randomBytes(16),
      });
    const sale = await mkTx(p._id, imps.sales, 'sales', ymdToDay(2026, 11, 30) ?? 0, 12_345, 'TRF 424242', 1);
    const strayBank = await mkTx(p._id, imps.bank, 'bank', ymdToDay(2026, 11, 30) ?? 0, 99_900, 'DEP 777111', 1);
    const alert = (txId: Types.ObjectId, type: string) =>
      AlertModel.create({ businessId, reconciliationId: rec._id, runId: run._id, periodId: p._id, alertKey: randomBytes(16), type, severity: 'low', severityRank: 1, amountCents: 1, currency: 'GTQ', txIds: [txId], day: 1, reason: { code: 'x', message: 'x' }, status: 'open' });
    await alert(sale._id, 'venta_sin_cobro');
    await alert(strayBank._id, 'pago_no_reportado');

    await PeriodModel.updateOne({ _id: p._id }, { $set: { status: 'closing' } });
    const closed = await closePeriod(p._id, log);
    expect(closed.count).toBe(2);
    const target = await PeriodModel.findOne({ businessId, key: '2026-12' }).lean().orFail();

    // El cobro llega en el mes nuevo, en un import normal.
    const bankImp = await ImportModel.create({ businessId, periodId: target._id, source: 'bank', kind: 'file', status: 'done', fileHash: randomBytes(16) });
    await mkTx(target._id, bankImp._id, 'bank', ymdToDay(2026, 12, 2) ?? 0, 12_345, 'TRF 424242', 1);

    const res = await request(ctx.app).post('/api/v1/reconciliations').set('Cookie', owner.cookie).set('Origin', TEST_ORIGIN).send({ periodId: target._id.toString() });
    expect(res.status).toBe(202);
    const newRun = await RunModel.findById(res.body.data.runId).lean().orFail();
    const carryImps = await ImportModel.find({ periodId: target._id, kind: 'carryover' }).lean();
    expect(carryImps).toHaveLength(2);
    const ids = newRun.importIds.map(String);
    for (const i of carryImps) expect(ids).toContain(String(i._id));
    expect(ids).toContain(String(bankImp._id));

    await RunModel.updateOne({ _id: newRun._id }, { $set: { status: 'running' } });
    await runMatch(newRun as unknown as RunDoc);
    const copy = await TransactionModel.findOne({ periodId: target._id, carriedFromTxId: sale._id }).lean().orFail();
    const m = await MatchModel.findOne({ runId: newRun._id, salesTxIds: copy._id }).lean().orFail();
    expect(m.bankTxIds).toHaveLength(1);
    const alerts = await AlertModel.find({ runId: newRun._id }).lean();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ type: 'pago_no_reportado', carried: true });
  });
});
