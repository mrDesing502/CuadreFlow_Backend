import { randomBytes } from 'node:crypto';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { ReconciliationModel as RecM, RunModel as RunM } from '../../reconciliations/reconciliations.model.js';
import { TransactionModel as TxM } from '../../transactions/transactions.model.js';
import { MatchModel as MatchM } from '../matches.model.js';

// Los modelos tipados de mongoose son demasiado estrictos para sembrar datos mínimos.
type Loose = mongoose.Model<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const MatchModel = MatchM as unknown as Loose;
const ReconciliationModel = RecM as unknown as Loose;
const RunModel = RunM as unknown as Loose;
const TransactionModel = TxM as unknown as Loose;

let ctx: TestContext;
let owner: { cookie: string; businessId: string };
let other: { cookie: string; businessId: string };
let recId: string;
let emptyRecId: string;
let oldRunMatchId: string;
let activeMatchIds: string[] = [];

const api = () => request(ctx.app);
const oid = () => new Types.ObjectId();
const idOf = (d: unknown) => (d as { _id: Types.ObjectId })._id;

async function seedRec(businessId: string, withRun: boolean) {
  const b = new Types.ObjectId(businessId);
  const periodId = oid();
  const rec = { _id: idOf(await ReconciliationModel.create({ businessId: b, periodId, lastRunNo: 2 })) };
  if (!withRun) return { rec, b, periodId };
  const mkRun = (runNo: number, status: string) =>
    RunModel.create({ businessId: b, reconciliationId: rec._id, periodId, runNo, status, jobId: `j-${runNo}-${oid()}`, importIds: [oid()], settingsSnapshot: {} });
  const old = { _id: idOf(await mkRun(1, 'superseded')) };
  const active = { _id: idOf(await mkRun(2, 'done')) };
  await ReconciliationModel.updateOne({ _id: rec._id }, { $set: { activeRunId: active._id } });
  return { rec, b, periodId, old, active };
}

function matchDoc(base: { b: Types.ObjectId; rec: { _id: Types.ObjectId }; periodId: Types.ObjectId }, runId: Types.ObjectId, score: number, over: Record<string, unknown> = {}) {
  return {
    businessId: base.b, reconciliationId: base.rec._id, runId, periodId: base.periodId,
    pairKey: randomBytes(16), kind: '1:1', pass: 'P1', status: 'auto', score,
    breakdown: { amount: 100 }, bankTxIds: [oid()], salesTxIds: [oid()],
    bankAmountCents: 1000, salesAmountCents: 1000, expectedCents: 1000, diffCents: 0, currency: 'GTQ',
    dayMin: 20000, dayDiff: 0, refBank: 'R1', refSales: 'R1', ...over,
  };
}

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@t.com', role: 'owner' });
  other = await createAndLogin(ctx.app, { email: 'otro@t.com', role: 'owner', businessId: '6760a0000000000000000b99' });
  const s = await seedRec(owner.businessId, true);
  recId = s.rec._id.toString();
  if (!s.old || !s.active) throw new Error('seed');
  // Activa: scores 10,20,30,30,40,50,60 (empates en 30 para probar el desempate por _id).
  const scores = [10, 20, 30, 30, 40, 50, 60];
  const docs = scores.map((sc, i) =>
    matchDoc(s, s.active._id, sc, { status: i % 2 ? 'suggested' : 'auto', pass: i < 3 ? 'P1' : 'P4' }),
  );
  const created = await MatchModel.create(docs);
  activeMatchIds = (created as unknown as unknown[]).map((m) => idOf(m).toString());
  oldRunMatchId = idOf(await MatchModel.create(matchDoc(s, s.old._id, 99))).toString();
  emptyRecId = (await seedRec(owner.businessId, false)).rec._id.toString();
});
afterAll(async () => {
  await ctx.close();
});

describe('GET /reconciliations/:id/matches', () => {
  it('sin sesión → 401; conciliación ajena o inexistente → 404', async () => {
    expect((await api().get(`/api/v1/reconciliations/${recId}/matches`)).status).toBe(401);
    expect((await api().get(`/api/v1/reconciliations/${recId}/matches`).set('Cookie', other.cookie)).status).toBe(404);
    expect((await api().get(`/api/v1/reconciliations/${oid()}/matches`).set('Cookie', owner.cookie)).status).toBe(404);
  });

  it('pagina con cursor sin repetir ni saltar (asc y desc), y oculta la corrida no activa', async () => {
    for (const sort of ['score', '-score']) {
      const seen: string[] = [];
      const scores: number[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard++) {
        const q: URLSearchParams = new URLSearchParams({ sort, limit: '3', ...(cursor ? { cursor } : {}) });
        const res: request.Response = await api().get(`/api/v1/reconciliations/${recId}/matches?${q}`).set('Cookie', owner.cookie);
        expect(res.status).toBe(200);
        for (const it of res.body.data.items) {
          seen.push(it.id);
          scores.push(it.score);
        }
        cursor = res.body.data.nextCursor;
        if (!cursor) break;
      }
      expect(new Set(seen).size).toBe(7);
      expect(seen.sort()).toEqual([...activeMatchIds].sort());
      expect(seen).not.toContain(oldRunMatchId);
      const sorted = [...scores].sort((a, b) => (sort === 'score' ? a - b : b - a));
      expect(scores).toEqual(sorted);
    }
  });

  it('filtra por status, pass y rango de score; el item tiene la forma esperada', async () => {
    const get = (qs: string) => api().get(`/api/v1/reconciliations/${recId}/matches?${qs}`).set('Cookie', owner.cookie);
    const a = await get('status=suggested');
    expect(a.body.data.items.map((i: { status: string }) => i.status)).toEqual(['suggested', 'suggested', 'suggested']);
    const b = await get('pass=P1');
    expect(b.body.data.items).toHaveLength(3);
    const c = await get('minScore=30&maxScore=50');
    expect(c.body.data.items.map((i: { score: number }) => i.score)).toEqual([30, 30, 40, 50]);
    expect(c.body.data.items[0]).toMatchObject({ kind: '1:1', diffCents: 0, dayDiff: 0, refBank: 'R1', version: 0 });
    expect(c.body.data.items[0]).not.toHaveProperty('breakdown');
    expect(c.body.data.nextCursor).toBeNull();
  });

  it('valida la query: limit, sort, status, cursor corrupto y operadores → 400', async () => {
    const bad = ['limit=0', 'limit=201', 'sort=date', 'status=otro', 'cursor=@@@', 'x=1', 'minScore[$gt]=1', 'status[$ne]=auto'];
    for (const qs of bad) {
      const res = await api().get(`/api/v1/reconciliations/${recId}/matches?${qs}`).set('Cookie', owner.cookie);
      expect(res.status, qs).toBe(400);
    }
  });

  it('sin corrida activa → página vacía', async () => {
    const res = await api().get(`/api/v1/reconciliations/${emptyRecId}/matches`).set('Cookie', owner.cookie);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ items: [], nextCursor: null });
  });
});

describe('GET /matches/:id', () => {
  it('devuelve breakdown y transacciones embebidas sin campos sensibles', async () => {
    const m = await MatchModel.findById(activeMatchIds[0]).lean();
    if (!m) throw new Error('seed');
    const base = { businessId: m.businessId, periodId: m.periodId, importId: oid(), currency: 'GTQ', date: new Date(), day: 20000, amountCents: 1000, contentHash: randomBytes(8) };
    await TransactionModel.create([
      { ...base, _id: m.bankTxIds[0], source: 'bank', rowNo: 4, rowHash: randomBytes(8), refRaw: 'REF-1', description: 'DEP', channel: 'transfer' },
      { ...base, _id: m.salesTxIds[0], source: 'sales', rowNo: 9, rowHash: randomBytes(8), channel: 'cash', processor: 'visa' },
    ]);
    const res = await api().get(`/api/v1/matches/${activeMatchIds[0]}`).set('Cookie', owner.cookie);
    expect(res.status).toBe(200);
    expect(res.body.data.breakdown).toEqual({ amount: 100 });
    expect(res.body.data.bank[0]).toMatchObject({ source: 'bank', rowNo: 4, refRaw: 'REF-1', channel: 'transfer' });
    expect(res.body.data.sales[0]).toMatchObject({ source: 'sales', rowNo: 9, processor: 'visa' });
    expect(JSON.stringify(res.body)).not.toMatch(/contentHash|rowHash/);
  });

  it('match de otro negocio, de corrida no activa o inexistente → 404; id inválido → 400', async () => {
    expect((await api().get(`/api/v1/matches/${activeMatchIds[0]}`).set('Cookie', other.cookie)).status).toBe(404);
    expect((await api().get(`/api/v1/matches/${oldRunMatchId}`).set('Cookie', owner.cookie)).status).toBe(404);
    expect((await api().get(`/api/v1/matches/${oid()}`).set('Cookie', owner.cookie)).status).toBe(404);
    expect((await api().get('/api/v1/matches/xyz').set('Cookie', owner.cookie)).status).toBe(400);
    expect(mongoose.connection.readyState).toBe(1);
  });
});
