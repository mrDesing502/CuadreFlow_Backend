import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { ActivityModel } from '../../activity/activity.model.js';
import { settingsRepo } from '../settings.repo.js';

let ctx: TestContext;
let owner: { cookie: string; businessId: string };
let reviewer: { cookie: string };

beforeAll(async () => {
  ctx = await setupTestApp();
  owner = await createAndLogin(ctx.app, { email: 'owner@set.test', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'rev@set.test', role: 'reviewer', businessId: owner.businessId });
});
afterAll(async () => {
  await ctx.close();
});

const get = (cookie: string) => request(ctx.app).get('/api/v1/settings').set('Cookie', cookie);
const put = (cookie: string, body: unknown) => request(ctx.app).put('/api/v1/settings').set('Cookie', cookie).set('Origin', TEST_ORIGIN).send(body as object);

describe('settings API', () => {
  it('sin sesión 401', async () => {
    expect((await request(ctx.app).get('/api/v1/settings')).status).toBe(401);
  });

  it('GET por defecto y PUT incrementa version; GET y getEngineSettings lo reflejan', async () => {
    const r = await get(reviewer.cookie);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ retention: { months: 12 }, version: 1 });
    const matching = structuredClone(r.body.data.matching);
    matching.thresholds.auto = 90;
    matching.thresholds.suggested = 60;
    const p = await put(owner.cookie, { matching, retention: { months: 24 }, version: 1 });
    expect(p.status).toBe(200);
    expect(p.body.data).toMatchObject({ retention: { months: 24 }, version: 2 });
    expect(p.body.data.matching.thresholds).toMatchObject({ auto: 90, suggested: 60 });
    const g = await get(reviewer.cookie);
    expect(g.body.data).toMatchObject({ retention: { months: 24 }, version: 2 });
    expect((await settingsRepo.getEngineSettings(owner.businessId)).thresholds.auto).toBe(90);
    expect(await settingsRepo.getRetentionMonths(owner.businessId)).toBe(24);
    expect(await ActivityModel.countDocuments({ businessId: owner.businessId, action: 'settings.update' })).toBe(1);
  });

  it('version vieja 409', async () => {
    const cur = (await get(owner.cookie)).body.data;
    const stale = await put(owner.cookie, { matching: cur.matching, retention: cur.retention, version: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('CONFLICT');
  });

  it('rol no owner 403', async () => {
    const cur = (await get(owner.cookie)).body.data;
    expect((await put(reviewer.cookie, cur)).status).toBe(403);
  });

  it('campo extra o incoherente 400', async () => {
    const cur = (await get(owner.cookie)).body.data;
    expect((await put(owner.cookie, { ...cur, extra: 1 })).status).toBe(400);
    const bad = structuredClone(cur);
    bad.matching.thresholds.suggested = 99;
    bad.matching.thresholds.auto = 50;
    expect((await put(owner.cookie, bad)).status).toBe(400);
    const sev = structuredClone(cur);
    sev.matching.severity.mediumFromCents = sev.matching.severity.criticalFromCents + 1;
    expect((await put(owner.cookie, sev)).status).toBe(400);
    expect((await put(owner.cookie, { ...cur, retention: { months: 0 } })).status).toBe(400);
    expect((await put(owner.cookie, { ...cur, retention: { months: 121 } })).status).toBe(400);
    expect((await put(owner.cookie, { ...cur, matching: { ...cur.matching, extra: 1 } })).status).toBe(400);
  });
});
