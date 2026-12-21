import { Types, type Model } from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { createMaintenanceProcessor } from '../../../workers/maintenance/processor.js';
import { ActivityModel } from '../../activity/activity.model.js';
import { AlertModel } from '../../alerts/alerts.model.js';
import { ImportModel } from '../../imports/imports.model.js';
import { MatchModel } from '../../matches/matches.model.js';
import { ReconciliationModel, RunModel } from '../../reconciliations/reconciliations.model.js';
import { SettingsModel } from '../../settings/settings.model.js';
import { TransactionModel } from '../../transactions/transactions.model.js';
import { PeriodModel } from '../periods.model.js';
import { purgeRetention, subtractMonthsUtc } from '../periods.purge.js';
import { DiskStorage } from '../../../lib/storage/index.js';

type Loose = Model<{ _id: Types.ObjectId; [k: string]: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATA = [AlertModel, MatchModel, RunModel, ReconciliationModel, TransactionModel, ImportModel].map((m) => m as unknown as Loose);
const ALL = [PeriodModel, SettingsModel, ActivityModel, ...DATA.map(() => null)].filter(Boolean).concat(DATA as never[]) as unknown as Loose[];
const log = pino({ level: 'silent' });
const oid = () => new Types.ObjectId();
const NOW = new Date('2026-12-17T12:00:00Z');
const monthsAgo = (n: number) => subtractMonthsUtc(NOW, n);

let ctx: TestContext;
let owner: { cookie: string; businessId: string; userId: string };

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@pg.test', role: 'owner' });
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await Promise.all(ALL.map((m) => m.deleteMany({})));
});

/** Período con una fila en cada colección (insert crudo: sin validar campos irrelevantes). */
async function seed(businessId: Types.ObjectId, key: string, status: string, closedAt?: Date) {
  const periodId = oid();
  await PeriodModel.collection.insertOne({ _id: periodId, businessId, key, startsAt: new Date(0), endsAt: new Date(1), status, writeSeq: 0, version: 1, ...(closedAt ? { closedAt, closedBy: oid() } : {}) });
  const f = { businessId, periodId };
  for (const m of DATA) await m.collection.insertMany(
      (m === (ReconciliationModel as unknown) ? [1] : [1, 2]).map((n) => ({ ...f, runId: oid(), alertKey: `k${n}${oid()}`, pairKey: `p${oid()}`, reconciliationId: oid(), runNo: n, rowNo: n, importId: oid(), source: 'bank', fileHash: oid(), rowHash: oid(), contentHash: oid(), kind: 'file' })),
    );
  return periodId;
}
const counts = async (businessId: Types.ObjectId, periodId: Types.ObjectId) =>
  Promise.all(DATA.map((m) => m.countDocuments({ businessId, periodId }).exec()));

describe('purgeRetention', () => {
  it('purga entero el período cerrado viejo; lo demás queda intacto', async () => {
    const biz = new Types.ObjectId(owner.businessId);
    const old = await seed(biz, '2025-01', 'closed', monthsAgo(13));
    const recent = await seed(biz, '2026-10', 'closed', monthsAgo(2));
    const open = await seed(biz, '2026-11', 'open');
    const otherBiz = oid();
    const otherOld = await seed(otherBiz, '2025-01', 'closed', monthsAgo(13));

    const res = await purgeRetention(log, NOW);
    expect(res.periodsPurged).toBe(2);
    expect(await counts(biz, old)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await PeriodModel.exists({ _id: old })).toBeNull();
    expect(await counts(biz, recent)).toEqual([2, 2, 2, 1, 2, 2]);
    expect(await counts(biz, open)).toEqual([2, 2, 2, 1, 2, 2]);
    expect(await PeriodModel.exists({ _id: recent })).not.toBeNull();
    // el otro negocio usa su propia retención (12 por defecto) y también se purga
    expect(await counts(otherBiz, otherOld)).toEqual([0, 0, 0, 0, 0, 0]);
    const act = await ActivityModel.find({ businessId: biz, action: 'period.purge' }).lean();
    expect(act).toHaveLength(1);
    expect(act[0]?.reason).toContain('2025-01');
    expect(String(act[0]?.entityId)).toBe(old.toString());
  });

  it('respeta la retención personalizada', async () => {
    const biz = new Types.ObjectId(owner.businessId);
    await SettingsModel.collection.insertOne({ businessId: biz, retention: { months: 1 }, version: 1 });
    const p2 = await seed(biz, '2026-10', 'closed', monthsAgo(2));
    const p0 = await seed(biz, '2026-11', 'closed', new Date(NOW.getTime() - 86_400_000));
    await purgeRetention(log, NOW);
    expect(await PeriodModel.exists({ _id: p2 })).toBeNull();
    expect(await PeriodModel.exists({ _id: p0 })).not.toBeNull();
  });

  it('reanuda un período en purging con datos parciales', async () => {
    const biz = new Types.ObjectId(owner.businessId);
    const id = await seed(biz, '2025-01', 'purging', monthsAgo(13));
    await AlertModel.deleteMany({ businessId: biz, periodId: id });
    await MatchModel.deleteMany({ businessId: biz, periodId: id });
    const res = await purgeRetention(log, NOW);
    expect(res.periodsPurged).toBe(1);
    expect(await counts(biz, id)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await PeriodModel.exists({ _id: id })).toBeNull();
    // idempotente
    expect((await purgeRetention(log, NOW)).periodsPurged).toBe(0);
  });

  it('reabrir un período en purging responde 409', async () => {
    const biz = new Types.ObjectId(owner.businessId);
    const id = await seed(biz, '2025-01', 'purging', monthsAgo(13));
    const r = await request(ctx.app).post(`/api/v1/periods/${id}/reopen`).set('Cookie', owner.cookie).set('Origin', TEST_ORIGIN).send({ version: 1, reason: 'Motivo de prueba largo' });
    expect(r.status).toBe(409);
  });

  it('el procesador de maintenance despacha la tarea purgeRetention', async () => {
    const biz = new Types.ObjectId(owner.businessId);
    const id = await seed(biz, '2025-01', 'closed', monthsAgo(13));
    const proc = createMaintenanceProcessor({ log, uploads: new DiskStorage(ctx.uploadDir), normalizeQueue: { getJob: async () => undefined }, orphanHours: 24, staleHours: 24, now: () => NOW.getTime() });
    const out = (await proc({ id: 'j1', data: { task: 'purgeRetention' } } as never, 'tok')) as { periodsPurged: number };
    expect(out.periodsPurged).toBe(1);
    expect(await PeriodModel.exists({ _id: id })).toBeNull();
  });
});

describe('subtractMonthsUtc', () => {
  it('ajusta fin de mes', () => {
    expect(subtractMonthsUtc(new Date('2026-03-31T00:00:00Z'), 1).toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(subtractMonthsUtc(new Date('2026-01-15T00:00:00Z'), 13).toISOString()).toBe('2024-12-15T00:00:00.000Z');
  });
});
