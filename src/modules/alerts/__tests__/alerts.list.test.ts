import { randomBytes } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { ReconciliationModel as RecM, RunModel as RunM } from '../../reconciliations/reconciliations.model.js';
import { TransactionModel as TxM } from '../../transactions/transactions.model.js';
import { AlertModel as AlertM } from '../alerts.model.js';

type Loose = Model<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const AlertModel = AlertM as unknown as Loose;
const ReconciliationModel = RecM as unknown as Loose;
const RunModel = RunM as unknown as Loose;
const TransactionModel = TxM as unknown as Loose;

let ctx: TestContext;
let owner: { cookie: string; businessId: string };
let reviewer: { cookie: string };
let other: { cookie: string };
let recId: string;
let emptyRecId: string;
let openIds: string[] = [];
let txA: Types.ObjectId;
let txB: Types.ObjectId;
let withTxAlertId: string;

const oid = () => new Types.ObjectId();
const idOf = (d: unknown) => (d as { _id: Types.ObjectId })._id;
const get = (url: string, cookie = owner.cookie) => request(ctx.app).get(`/api/v1${url}`).set('Cookie', cookie);
const RANK = { low: 1, medium: 2, high: 3, critical: 4 } as const;

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@a.test', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'rev@a.test', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@a.test', role: 'owner', businessId: '6760a0000000000000000b99' });
  const b = new Types.ObjectId(owner.businessId);
  const periodId = oid();
  const rec = idOf(await ReconciliationModel.create({ businessId: b, periodId, lastRunNo: 2 }));
  const mkRun = async (runNo: number, status: string) =>
    idOf(await RunModel.create({ businessId: b, reconciliationId: rec, periodId, runNo, status, jobId: `j-${runNo}-${oid()}`, importIds: [oid()], settingsSnapshot: {} }));
  const oldRun = await mkRun(1, 'superseded');
  const run = await mkRun(2, 'done');
  await ReconciliationModel.updateOne({ _id: rec }, { $set: { activeRunId: run } });
  recId = rec.toString();
  emptyRecId = idOf(await ReconciliationModel.create({ businessId: b, periodId: oid(), lastRunNo: 0 })).toString();

  const mkTx = async (n: number) =>
    idOf(await TransactionModel.create({
      businessId: b, periodId, importId: oid(), source: 'bank', rowNo: n, date: new Date(), day: 20000 + n, amountCents: 100 * n, currency: 'GTQ',
      refRaw: `R${n}`, description: `d${n}`, channel: 'transfer', contentHash: randomBytes(16), rowHash: randomBytes(16),
    }));
  txA = await mkTx(1);
  txB = await mkTx(2);

  const alert = (severity: keyof typeof RANK, type: string, over: Record<string, unknown> = {}) => ({
    businessId: b, reconciliationId: rec, runId: run, periodId, alertKey: randomBytes(16), type, severity, severityRank: RANK[severity],
    amountCents: 500, currency: 'GTQ', txIds: [oid()], day: 20010, reason: { code: 'sin_cobro', message: 'Sin cobro' }, status: 'open', ...over,
  });
  // Empates de severidad (3 high, 3 medium) para probar el desempate por _id; se mezclan tipos.
  const specs: [keyof typeof RANK, string][] = [
    ['high', 'venta_sin_cobro'], ['low', 'pendiente_acreditacion'], ['high', 'pago_no_reportado'], ['critical', 'monto_alterado'],
    ['medium', 'venta_sin_cobro'], ['high', 'venta_sin_cobro'], ['medium', 'duplicado'], ['medium', 'venta_sin_cobro'], ['critical', 'pago_no_reportado'],
  ];
  const docs = specs.map(([s, t], i) => alert(s, t, i === 0 ? { txIds: [txA, txB], carried: true, matchId: oid() } : {}));
  const created = await AlertModel.create(docs);
  const list = created as unknown as { _id: Types.ObjectId }[];
  openIds = list.map((x) => x._id.toString());
  withTxAlertId = openIds[0] ?? '';
  // No visibles: descartada, resuelta, otra corrida.
  await AlertModel.create([alert('critical', 'venta_sin_cobro', { status: 'dismissed' }), alert('critical', 'venta_sin_cobro', { status: 'resolved' }), alert('critical', 'venta_sin_cobro', { runId: oldRun })]);
});
afterAll(async () => {
  await ctx.close();
});

describe('GET /reconciliations/:id/alerts', () => {
  it('401 sin sesión; 404 de otro negocio o inexistente; 400 con query inválida', async () => {
    expect((await request(ctx.app).get(`/api/v1/reconciliations/${recId}/alerts`)).status).toBe(401);
    expect((await get(`/reconciliations/${recId}/alerts`, other.cookie)).status).toBe(404);
    expect((await get(`/reconciliations/${oid()}/alerts`)).status).toBe(404);
    for (const q of ['type=nope', 'severity=x', 'limit=0', 'limit=201', 'extra=1', 'cursor=@@@']) {
      expect((await get(`/reconciliations/${recId}/alerts?${q}`)).status).toBe(400);
    }
  });

  it('solo abiertas de la corrida activa, severidad desc y _id desc; cualquier rol', async () => {
    const res = await get(`/reconciliations/${recId}/alerts`, reviewer.cookie);
    expect(res.status).toBe(200);
    const items = res.body.data.items as { id: string; severity: string }[];
    expect(items).toHaveLength(9);
    expect(res.body.data.nextCursor).toBeNull();
    const ranks = items.map((i) => RANK[i.severity as keyof typeof RANK]);
    expect(ranks).toEqual([...ranks].sort((a, b) => b - a));
    // Dentro de cada severidad, _id descendente.
    for (let i = 1; i < items.length; i++) {
      const a = items[i - 1];
      const c = items[i];
      if (a && c && a.severity === c.severity) expect(a.id > c.id).toBe(true);
    }
  });

  it('forma del item, con transacciones públicas y matchId', async () => {
    const res = await get(`/reconciliations/${recId}/alerts?severity=high&type=venta_sin_cobro&limit=200`);
    const items = res.body.data.items as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(items).toHaveLength(2);
    const withTx = items.find((i) => i.id === withTxAlertId);
    expect(withTx).toMatchObject({ type: 'venta_sin_cobro', severity: 'high', amountCents: 500, currency: 'GTQ', day: 20010, reason: { code: 'sin_cobro', message: 'Sin cobro' }, carried: true });
    expect(typeof withTx?.matchId).toBe('string');
    expect(withTx?.transactions.map((t: { id: string }) => t.id).sort()).toEqual([txA.toString(), txB.toString()].sort());
    expect(Object.keys(withTx?.transactions[0]).sort()).toEqual(['amountCents', 'channel', 'currency', 'day', 'description', 'id', 'processor', 'refRaw', 'rowNo', 'source']);
    const plain = items.find((i) => i.id !== withTxAlertId);
    expect(plain).toMatchObject({ carried: false, matchId: null, transactions: [] });
  });

  it('filtros por type y severity', async () => {
    const byType = await get(`/reconciliations/${recId}/alerts?type=venta_sin_cobro`);
    expect(byType.body.data.items).toHaveLength(4);
    const bySev = await get(`/reconciliations/${recId}/alerts?severity=critical`);
    expect(bySev.body.data.items).toHaveLength(2);
    const both = await get(`/reconciliations/${recId}/alerts?severity=medium&type=duplicado`);
    expect(both.body.data.items).toHaveLength(1);
  });

  it('pagina completa sin repetidos ni huecos (con y sin filtro)', async () => {
    for (const filter of ['', '&severity=high', '&type=venta_sin_cobro']) {
      const full = await get(`/reconciliations/${recId}/alerts?limit=200${filter}`);
      const expected = (full.body.data.items as { id: string }[]).map((i) => i.id);
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 20; guard++) {
        const res = await get(`/reconciliations/${recId}/alerts?limit=2${filter}${cursor ? `&cursor=${cursor}` : ''}`);
        expect(res.status).toBe(200);
        seen.push(...(res.body.data.items as { id: string }[]).map((i) => i.id));
        cursor = res.body.data.nextCursor as string | null;
        if (!cursor) break;
      }
      expect(seen).toEqual(expected);
      expect(new Set(seen).size).toBe(seen.length);
    }
  });

  it('sin corrida activa → página vacía', async () => {
    const res = await get(`/reconciliations/${emptyRecId}/alerts`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ items: [], nextCursor: null });
  });
});
