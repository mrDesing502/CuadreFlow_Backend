import { randomBytes } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { MatchModel as MatchM } from '../../matches/matches.model.js';
import { ReconciliationModel as RecM, RunModel as RunM } from '../../reconciliations/reconciliations.model.js';
import { TransactionModel as TxM } from '../transactions.model.js';
import { parseAmountQuery } from '../transactions.schemas.js';

type Loose = Model<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const MatchModel = MatchM as unknown as Loose;
const ReconciliationModel = RecM as unknown as Loose;
const RunModel = RunM as unknown as Loose;
const TransactionModel = TxM as unknown as Loose;

let ctx: TestContext;
let owner: { cookie: string; businessId: string };
let reviewer: { cookie: string };
let other: { cookie: string };
let recId: string;
let emptyRecId: string;
let b: Types.ObjectId;
let periodId: Types.ObjectId;
let importId: Types.ObjectId;
let runId: Types.ObjectId;
let n = 0;

const oid = () => new Types.ObjectId();
const idOf = (d: unknown) => (d as { _id: Types.ObjectId })._id;
const get = (url: string, cookie = owner.cookie) => request(ctx.app).get(`/api/v1${url}`).set('Cookie', cookie);
const url = (qs: string) => `/reconciliations/${recId}/transactions?${qs}`;
const refsOf = (res: request.Response) => (res.body.data.items as { refRaw: string | null }[]).map((i) => i.refRaw);

async function tx(name: string, source: 'bank' | 'sales', day: number, amountCents: number, over: Record<string, unknown> = {}) {
  const id = idOf(
    await TransactionModel.create({
      businessId: b, periodId, importId, source, rowNo: ++n, date: new Date(), day, amountCents, currency: 'GTQ',
      refRaw: name, description: `desc ${name}`, channel: 'transfer', contentHash: randomBytes(16), rowHash: randomBytes(16), ...over,
    }),
  );
  return id;
}
async function match(bank: Types.ObjectId[], sales: Types.ObjectId[], over: Record<string, unknown> = {}) {
  await MatchModel.create({
    businessId: b, reconciliationId: new Types.ObjectId(recId), runId, periodId, pairKey: randomBytes(16), kind: '1:1', pass: 'P1', status: 'auto', score: 90,
    breakdown: {}, bankTxIds: bank, salesTxIds: sales, bankAmountCents: 1, salesAmountCents: 1, expectedCents: 1, diffCents: 0, currency: 'GTQ',
    dayMin: 1, dayDiff: 0, ...over,
  });
}

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@f.test', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'rev@f.test', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@f.test', role: 'owner', businessId: '6760a0000000000000000b99' });
  b = new Types.ObjectId(owner.businessId);
  periodId = oid();
  importId = oid();
  const rec = idOf(await ReconciliationModel.create({ businessId: b, periodId, lastRunNo: 1 }));
  runId = idOf(await RunModel.create({ businessId: b, reconciliationId: rec, periodId, runNo: 1, status: 'done', jobId: `j-${oid()}`, importIds: [importId], settingsSnapshot: {} }));
  await ReconciliationModel.updateOne({ _id: rec }, { $set: { activeRunId: runId } });
  recId = rec.toString();
  emptyRecId = idOf(await ReconciliationModel.create({ businessId: b, periodId: oid(), lastRunNo: 0 })).toString();

  // Banco: ocupadas (matcheada auto y confirmada), rechazada (libre), libres con empates de día.
  const usedA = await tx('USED-A', 'bank', 10, 100);
  const usedB = await tx('USED-B', 'bank', 10, 100);
  const rejected = await tx('REJ', 'bank', 11, 100);
  const sUsed = await tx('S-USED', 'sales', 10, 100);
  const sRej = await tx('S-REJ', 'sales', 11, 100);
  await match([usedA], [sUsed]);
  await match([usedB], [oid()], { status: 'confirmed' });
  await match([rejected], [sRej], { status: 'rejected', active: false });
  for (const [name, day, amount, extra] of [
    ['F1', 12, 12550, {}], ['F2', 12, 12550, {}], ['F3', 12, 99, {}], ['F4', 13, -12550, {}], ['F5', 9, 125000, {}],
    ['Pago.*Juan', 14, 700, {}], ['Pago (x', 14, 701, {}], ['Pagoabc', 14, 702, {}], ['MAYUS', 15, 703, { refRaw: 'Abono Tienda' }],
    ['D1', 15, 704, { refRaw: 'sin match', description: 'Cliente ÑANDÚ' }],
  ] as [string, number, number, Record<string, unknown>][]) await tx(name, 'bank', day, amount, extra);
  // Otro import (no es de la corrida) y otro negocio: nunca aparecen.
  await tx('OTHER-IMPORT', 'bank', 12, 5, { importId: oid() });
  await tx('OTHER-BIZ', 'bank', 12, 5, { businessId: oid() });
});
afterAll(async () => {
  await ctx.close();
});

describe('parseAmountQuery', () => {
  it('interpreta montos y descarta lo demás', () => {
    expect(parseAmountQuery('125')).toBe(12500);
    expect(parseAmountQuery('125.5')).toBe(12550);
    expect(parseAmountQuery('125.50')).toBe(12550);
    expect(parseAmountQuery('1,250.00')).toBe(125000);
    expect(parseAmountQuery('-3.07')).toBe(307);
    for (const bad of ['abc', '12a', '1.234', '1,25', '', '.5', '1e3']) expect(parseAmountQuery(bad)).toBeNull();
  });
});

describe('GET /reconciliations/:id/transactions', () => {
  it('401 sin sesión; 404 ajena/inexistente; 400 con query inválida; cualquier rol', async () => {
    expect((await request(ctx.app).get(`/api/v1${url('source=bank')}`)).status).toBe(401);
    expect((await get(url('source=bank'), other.cookie)).status).toBe(404);
    expect((await get(`/reconciliations/${oid()}/transactions?source=bank`)).status).toBe(404);
    for (const q of ['', 'source=x', 'source=bank&limit=0', 'source=bank&limit=201', 'source=bank&q=', 'source=bank&q=' + 'a'.repeat(81), 'source=bank&z=1', 'source=bank&cursor=@@']) {
      expect((await get(url(q))).status).toBe(400);
    }
    expect((await get(url('source=bank'), reviewer.cookie)).status).toBe(200);
  });

  it('excluye las de matches activos (auto/confirmado), incluye rechazados, orden day asc y _id asc', async () => {
    const res = await get(url('source=bank&limit=200'));
    const refs = refsOf(res);
    expect(refs).not.toContain('USED-A');
    expect(refs).not.toContain('USED-B');
    expect(refs).toContain('REJ');
    expect(refs).not.toContain('OTHER-IMPORT');
    expect(refs).not.toContain('OTHER-BIZ');
    expect(refs).not.toContain('S-REJ');
    const items = res.body.data.items as { day: number; id: string }[];
    for (let i = 1; i < items.length; i++) {
      const a = items[i - 1];
      const c = items[i];
      if (!a || !c) continue;
      expect(a.day < c.day || (a.day === c.day && a.id < c.id)).toBe(true);
    }
    expect(items[0]).toMatchObject({ day: 9 });
    const sales = await get(url('source=sales&limit=200'));
    expect(refsOf(sales)).toEqual(['S-REJ']);
  });

  it('q busca texto sin distinguir mayúsculas en refRaw y description, escapando la regex', async () => {
    expect(refsOf(await get(url('source=bank&q=abono%20tienda')))).toEqual(['Abono Tienda']);
    expect(refsOf(await get(url('source=bank&q=%C3%B1and%C3%BA')))).toEqual(['sin match']);
    expect(refsOf(await get(url('source=bank&q=.*')))).toEqual(['Pago.*Juan']);
    expect(refsOf(await get(url('source=bank&q=Pago%20(')))).toEqual(['Pago (x']);
    expect(refsOf(await get(url('source=bank&q=(')))).toEqual(['Pago (x']);
    expect(refsOf(await get(url('source=bank&q=%5B')))).toEqual([]);
    expect(refsOf(await get(url('source=bank&q=zzz-no-existe')))).toEqual([]);
  });

  it('q con forma de monto incluye el monto exacto en valor absoluto', async () => {
    expect(refsOf(await get(url('source=bank&q=125.50'))).sort()).toEqual(['F1', 'F2', 'F4']);
    expect(refsOf(await get(url('source=bank&q=1,250.00')))).toEqual(['F5']);
    expect(refsOf(await get(url('source=bank&q=0.99')))).toEqual(['F3']);
  });

  it('pagina con empates de día sin repetir ni saltar', async () => {
    for (const extra of ['', '&q=F']) {
      const full = refsOf(await get(url(`source=bank&limit=200${extra}`)));
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 30; guard++) {
        const res = await get(url(`source=bank&limit=3${extra}${cursor ? `&cursor=${cursor}` : ''}`));
        expect(res.status).toBe(200);
        seen.push(...refsOf(res).map(String));
        cursor = res.body.data.nextCursor as string | null;
        if (!cursor) break;
      }
      expect(seen).toEqual(full);
      expect(new Set(seen).size).toBe(seen.length);
    }
  });

  it('sin corrida activa → página vacía', async () => {
    const res = await get(`/reconciliations/${emptyRecId}/transactions?source=bank`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ items: [], nextCursor: null });
  });
});
