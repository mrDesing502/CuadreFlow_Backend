import { randomBytes } from 'node:crypto';
import mongoose, { Types, type Model } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { ActivityModel } from '../../activity/activity.model.js';
import { AliasModel } from '../../aliases/aliases.model.js';
import { PeriodModel as PeriodM } from '../../periods/periods.model.js';
import { ReconciliationModel as RecM, RunModel as RunM } from '../../reconciliations/reconciliations.model.js';
import { TransactionModel as TxM } from '../../transactions/transactions.model.js';
import { MatchModel as MatchM } from '../matches.model.js';

type Loose = Model<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const MatchModel = MatchM as unknown as Loose;
const ReconciliationModel = RecM as unknown as Loose;
const RunModel = RunM as unknown as Loose;
const TransactionModel = TxM as unknown as Loose;
const PeriodModel = PeriodM as unknown as Loose;

let ctx: TestContext;
let owner: { cookie: string; businessId: string; userId: string };
let other: { cookie: string; businessId: string; userId: string };

const oid = () => new Types.ObjectId();
const idOf = (d: unknown) => (d as { _id: Types.ObjectId })._id;
const call = (method: 'patch' | 'post', url: string, cookie: string, body: unknown) =>
  request(ctx.app)[method](`/api/v1${url}`).set('Cookie', cookie).set('Origin', TEST_ORIGIN).send(body as object);

interface Seed {
  b: Types.ObjectId;
  periodId: Types.ObjectId;
  recId: string;
  runId: Types.ObjectId;
  importId: Types.ObjectId;
}
let n = 0;
let pk = 0;
async function seed(businessId: string, periodStatus = 'open'): Promise<Seed> {
  const b = new Types.ObjectId(businessId);
  const periodId = idOf(await PeriodModel.create({ businessId: b, key: `${2000 + (++pk % 90)}-${String((pk % 12) + 1).padStart(2, '0')}`, startsAt: new Date(), endsAt: new Date(), status: periodStatus, writeSeq: 0 }));
  const rec = idOf(await ReconciliationModel.create({ businessId: b, periodId, lastRunNo: 1 }));
  const importId = oid();
  const runId = idOf(await RunModel.create({ businessId: b, reconciliationId: rec, periodId, runNo: 1, status: 'done', jobId: `j-${oid()}`, importIds: [importId], settingsSnapshot: {} }));
  await ReconciliationModel.updateOne({ _id: rec }, { $set: { activeRunId: runId } });
  return { b, periodId, recId: rec.toString(), runId, importId };
}

async function tx(s: Seed, source: 'bank' | 'sales', amountCents: number, refSig: string, day = 20000, refNums: string[] = []) {
  return idOf(
    await TransactionModel.create({
      businessId: s.b, periodId: s.periodId, importId: s.importId, source, rowNo: ++n, date: new Date(), day, amountCents,
      currency: 'GTQ', refRaw: refSig, refText: refSig, refSig, refNums, channel: 'transfer',
      contentHash: randomBytes(16), rowHash: randomBytes(16),
    }),
  );
}

async function match(s: Seed, bank: Types.ObjectId[], sales: Types.ObjectId[], over: Record<string, unknown> = {}) {
  const m = await MatchModel.create({
    businessId: s.b, reconciliationId: new Types.ObjectId(s.recId), runId: s.runId, periodId: s.periodId,
    pairKey: randomBytes(16), kind: '1:1', pass: 'P4', status: 'suggested', score: 70,
    breakdown: { reference: { s: 0.4, detail: 'Similitud de texto 40 %' } },
    bankTxIds: bank, salesTxIds: sales, bankAmountCents: 1000, salesAmountCents: 1000, expectedCents: 1000,
    diffCents: 0, currency: 'GTQ', dayMin: 20000, dayDiff: 0, version: 0, ...over,
  });
  return idOf(m).toString();
}

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@t.com', role: 'owner' });
  other = await createAndLogin(ctx.app, { email: 'otro@t.com', role: 'owner', businessId: '6760a0000000000000000b99' });
});
afterAll(async () => {
  await ctx.close();
});

describe('PATCH /matches/:id', () => {
  it('confirm: OK, sube version y toca writeSeq; version vieja → 409; confirmar un rechazado → 409', async () => {
    const s = await seed(owner.businessId);
    const m = await match(s, [await tx(s, 'bank', 1000, 'ABC')], [await tx(s, 'sales', 1000, 'ABC')]);
    const ok = await call('patch', `/matches/${m}`, owner.cookie, { action: 'confirm', version: 0 });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ id: m, status: 'confirmed', version: 1 });
    expect((await PeriodModel.findById(s.periodId).lean())?.writeSeq).toBe(1);
    expect((await call('patch', `/matches/${m}`, owner.cookie, { action: 'confirm', version: 0 })).body.error.code).toBe('CONFLICT');
    const rej = await match(s, [await tx(s, 'bank', 5, 'X')], [await tx(s, 'sales', 5, 'X')], { status: 'rejected', active: false });
    const bad = await call('patch', `/matches/${rej}`, owner.cookie, { action: 'confirm', version: 0 });
    expect(bad.status).toBe(409);
    expect(bad.body.error.code).toBe('INVALID_STATE');
  });

  it('valida el body (.strict, unión discriminada)', async () => {
    const id = oid().toString();
    expect((await call('patch', `/matches/${id}`, owner.cookie, { action: 'confirm', version: 0, x: 1 })).status).toBe(400);
    expect((await call('patch', `/matches/${id}`, owner.cookie, { action: 'nope', version: 0 })).status).toBe(400);
    expect((await call('patch', `/matches/${id}`, owner.cookie, { action: 'rematch', version: 0, bankTxIds: [], salesTxIds: [] })).status).toBe(400);
  });

  it('reject libera las tx y permite un match manual con ellas', async () => {
    const s = await seed(owner.businessId);
    const b = await tx(s, 'bank', 1000, 'ABC');
    const sa = await tx(s, 'sales', 1000, 'ABC');
    const m = await match(s, [b], [sa]);
    const manual = { bankTxIds: [b.toString()], salesTxIds: [sa.toString()] };
    expect((await call('post', `/reconciliations/${s.recId}/matches`, owner.cookie, manual)).body.error.code).toBe('INVALID_STATE');
    const res = await call('patch', `/matches/${m}`, owner.cookie, { action: 'reject', reason: 'no es', version: 0 });
    expect(res.body.data).toMatchObject({ status: 'rejected', version: 1 });
    expect((await MatchModel.findById(m).lean())?.active).toBe(false);
    const created = await call('post', `/reconciliations/${s.recId}/matches`, owner.cookie, { ...manual, note: 'a mano' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ status: 'confirmed', pass: 'manual', score: 100, kind: '1:1' });
    const acts = await ActivityModel.find({ businessId: new Types.ObjectId(owner.businessId), action: mongoose.trusted({ $in: ['match.reject', 'match.manual'] }) }).lean();
    expect(acts.map((a) => a.action).sort()).toContain('match.manual');
    expect(acts.find((a) => a.action === 'match.reject')).toMatchObject({ reason: 'no es', userId: new Types.ObjectId(owner.userId) });
    expect(acts.find((a) => a.action === 'match.reject')?.requestId).toBeTruthy();
  });

  it('rematch: rechaza el actual y crea uno manual confirmado; coherencia de montos', async () => {
    const s = await seed(owner.businessId);
    const b = await tx(s, 'bank', 3000, 'AAA', 20005);
    const s1 = await tx(s, 'sales', 1000, 'AAA', 20000);
    const s2 = await tx(s, 'sales', 1800, 'AAA', 20001);
    const wrong = await tx(s, 'sales', 999, 'ZZZ');
    const m = await match(s, [b], [wrong]);
    const res = await call('patch', `/matches/${m}`, owner.cookie, { action: 'rematch', bankTxIds: [b.toString()], salesTxIds: [s1.toString(), s2.toString()], version: 0 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ kind: '1:N', pass: 'manual', status: 'confirmed', score: 100, bankAmountCents: 3000, salesAmountCents: 2800, diffCents: 200, dayDiff: 5, replacedMatchId: m });
    expect((await MatchModel.findById(m).lean())).toMatchObject({ status: 'rejected', active: false });
    expect(await ActivityModel.countDocuments({ action: 'match.rematch', entityId: new Types.ObjectId(res.body.data.id) })).toBe(1);
  });

  it('tx usada en otro match activo → 409 INVALID_STATE; tx de otro período/lado → error', async () => {
    const s = await seed(owner.businessId);
    const b1 = await tx(s, 'bank', 1000, 'A');
    const s1 = await tx(s, 'sales', 1000, 'A');
    const b2 = await tx(s, 'bank', 1000, 'B');
    const s2 = await tx(s, 'sales', 1000, 'B');
    const m1 = await match(s, [b1], [s1]);
    await match(s, [b2], [s2], { status: 'confirmed' });
    const res = await call('patch', `/matches/${m1}`, owner.cookie, { action: 'rematch', bankTxIds: [b2.toString()], salesTxIds: [s1.toString()], version: 0 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
    expect((await MatchModel.findById(m1).lean())?.status).toBe('suggested'); // la transacción hizo rollback
    const s2tx = await seed(owner.businessId);
    const foreign = await tx(s2tx, 'bank', 1, 'F');
    const r2 = await call('patch', `/matches/${m1}`, owner.cookie, { action: 'rematch', bankTxIds: [foreign.toString()], salesTxIds: [s1.toString()], version: 0 });
    expect(r2.status).toBe(404);
    const r3 = await call('post', `/reconciliations/${s.recId}/matches`, owner.cookie, { bankTxIds: [s1.toString()], salesTxIds: [b1.toString()] });
    expect(r3.status).toBe(400);
  });

  it('período cerrado → 409 PERIOD_CLOSED (PATCH y POST)', async () => {
    const s = await seed(owner.businessId, 'closed');
    const b = await tx(s, 'bank', 1, 'A');
    const sa = await tx(s, 'sales', 1, 'A');
    const m = await match(s, [b], [sa]);
    expect((await call('patch', `/matches/${m}`, owner.cookie, { action: 'confirm', version: 0 })).body.error.code).toBe('PERIOD_CLOSED');
    const b2 = await tx(s, 'bank', 2, 'B');
    const s2 = await tx(s, 'sales', 2, 'B');
    expect((await call('post', `/reconciliations/${s.recId}/matches`, owner.cookie, { bankTxIds: [b2.toString()], salesTxIds: [s2.toString()] })).body.error.code).toBe('PERIOD_CLOSED');
    expect((await MatchModel.findById(m).lean())?.status).toBe('suggested');
  });

  it('otro negocio → 404', async () => {
    const s = await seed(owner.businessId);
    const m = await match(s, [await tx(s, 'bank', 1, 'A')], [await tx(s, 'sales', 1, 'A')]);
    expect((await call('patch', `/matches/${m}`, other.cookie, { action: 'confirm', version: 0 })).status).toBe(404);
    expect((await call('post', `/reconciliations/${s.recId}/matches`, other.cookie, { bankTxIds: [oid().toString()], salesTxIds: [oid().toString()] })).status).toBe(404);
  });

  it('alias: se aprende al confirmar (ref < 0.85) y se desaprende al rechazar uno que usó alias', async () => {
    const s = await seed(owner.businessId);
    const m = await match(s, [await tx(s, 'bank', 1000, 'TRANSFERENCIAS GRUPO K')], [await tx(s, 'sales', 1000, 'ALIMENTOS KOMPLETOS SA')]);
    const ok = await call('patch', `/matches/${m}`, owner.cookie, { action: 'confirm', version: 0 });
    expect(ok.body.data.aliasLearned).toBe(true);
    const biz = new Types.ObjectId(owner.businessId);
    expect(await AliasModel.findOne({ businessId: biz, bankSig: 'TRANSFERENCIAS GRUPO K', salesSig: 'ALIMENTOS KOMPLETOS SA' }).lean()).toMatchObject({ hits: 1, rejects: 0, source: 'learned' });

    const m2 = await match(s, [await tx(s, 'bank', 7, 'TRANSFERENCIAS GRUPO K')], [await tx(s, 'sales', 7, 'ALIMENTOS KOMPLETOS SA')], {
      breakdown: { reference: { s: 0.95, detail: 'Alias aprendido "TRANSFERENCIAS GRUPO K" ↔ "ALIMENTOS KOMPLETOS SA"' } },
    });
    const rej = await call('patch', `/matches/${m2}`, owner.cookie, { action: 'reject', version: 0 });
    expect(rej.status).toBe(200);
    expect((await AliasModel.findOne({ businessId: biz, bankSig: 'TRANSFERENCIAS GRUPO K' }).lean())?.rejects).toBe(1);
    // match con ref alta: no aprende
    const m3 = await match(s, [await tx(s, 'bank', 9, 'PAGO ABC')], [await tx(s, 'sales', 9, 'PAGO ABC')], { breakdown: { reference: { s: 1, detail: 'Número' } } });
    expect((await call('patch', `/matches/${m3}`, owner.cookie, { action: 'confirm', version: 0 })).body.data.aliasLearned).toBe(false);
  });

  it('activity: confirm registrado con requestId', async () => {
    const s = await seed(owner.businessId);
    const m = await match(s, [await tx(s, 'bank', 1, 'A')], [await tx(s, 'sales', 1, 'A')]);
    await call('patch', `/matches/${m}`, owner.cookie, { action: 'confirm', version: 0 });
    const a = await ActivityModel.findOne({ action: 'match.confirm', entityId: new Types.ObjectId(m) }).lean();
    expect(a).toMatchObject({ entityType: 'match', userId: new Types.ObjectId(owner.userId) });
    expect(a?.requestId).toBeTruthy();
  });
});
