import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { SYSTEM_TEMPLATES } from '../templates.seeds.js';

let ctx: TestContext;
let owner: { cookie: string; businessId: string };
let reviewer: { cookie: string };
let other: { cookie: string };

const body = {
  name: 'BI estado de cuenta',
  source: 'bank',
  bankCode: 'BI',
  fileType: 'csv',
  headerRow: 6,
  headers: ['Fecha', 'Descripción', 'No. Documento', 'Débito', 'Crédito'],
  columns: { date: 'Fecha', description: 'Descripción', reference: 'No. Documento', debit: 'Débito', credit: 'Crédito' },
  parse: { dateFormat: 'dd/MM/yyyy', decimalSep: '.', thousandsSep: ',', signMode: 'debitCredit', delimiter: ';' },
};

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@t.com', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'contador@t.com', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@t.com', role: 'owner', businessId: '6760a0000000000000000b99' });
});
afterAll(async () => {
  await ctx.close();
});

const api = () => request(ctx.app);

describe('templates', () => {
  it('sin sesión → 401 (deny-by-default)', async () => {
    expect((await api().get('/api/v1/templates')).status).toBe(401);
  });

  it('lista las plantillas de sistema sembradas', async () => {
    const res = await api().get('/api/v1/templates').set('Cookie', reviewer.cookie);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(SYSTEM_TEMPLATES.length);
    expect(res.body.data.every((t: { scope: string; hasFingerprint: boolean }) => t.scope === 'system' && t.hasFingerprint)).toBe(true);
    const bank = await api().get('/api/v1/templates?source=sales').set('Cookie', reviewer.cookie);
    expect(bank.body.data.every((t: { source: string }) => t.source === 'sales')).toBe(true);
  });

  it('query con operadores (?sort[$where]=) o campos desconocidos → 400', async () => {
    const res = await api().get('/api/v1/templates?sort[$where]=1').set('Cookie', owner.cookie);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  let id = '';
  it('owner crea (201); reviewer no puede (403); nombre repetido → 409', async () => {
    const res = await api().post('/api/v1/templates').set('Cookie', owner.cookie).send(body);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ scope: 'business', name: body.name, version: 1, hasFingerprint: true });
    id = res.body.data.id;
    expect((await api().post('/api/v1/templates').set('Cookie', reviewer.cookie).send(body)).status).toBe(403);
    const dup = await api().post('/api/v1/templates').set('Cookie', owner.cookie).send(body);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CONFLICT');
  });

  it('valida: __proto__ como columna, $ en nombres, reglas por signMode y campos extra', async () => {
    const bad = [
      { ...body, name: 'x1', columns: { ...body.columns, date: '__proto__' } },
      { ...body, name: 'x2', columns: { ...body.columns, date: '$where' } },
      { ...body, name: 'x3', columns: { date: 'Fecha' } },
      { ...body, name: 'x4', extra: 1 },
      { ...body, name: 'x5', parse: { ...body.parse, decimalSep: ',', thousandsSep: ',' } },
      { ...body, name: 'x6', sheet: 'Hoja1' },
    ];
    for (const b of bad) {
      const res = await api().post('/api/v1/templates').set('Cookie', owner.cookie).send(b);
      expect(res.status, JSON.stringify(b)).toBe(400);
    }
  });

  it('PATCH con versión optimista; versión vieja → 409', async () => {
    const ok = await api().patch(`/api/v1/templates/${id}`).set('Cookie', owner.cookie).send({ version: 1, headerRow: 3 });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ headerRow: 3, version: 2 });
    const stale = await api().patch(`/api/v1/templates/${id}`).set('Cookie', owner.cookie).send({ version: 1, headerRow: 4 });
    expect(stale.status).toBe(409);
    const invalid = await api()
      .patch(`/api/v1/templates/${id}`)
      .set('Cookie', owner.cookie)
      .send({ version: 2, parse: { ...body.parse, signMode: 'signed' } });
    expect(invalid.status).toBe(400); // signed exige la columna amount
  });

  it('las plantillas de sistema son de solo lectura', async () => {
    const list = await api().get('/api/v1/templates').set('Cookie', owner.cookie);
    const sys = list.body.data.find((t: { scope: string }) => t.scope === 'system');
    expect((await api().patch(`/api/v1/templates/${sys.id}`).set('Cookie', owner.cookie).send({ version: 1, headerRow: 1 })).status).toBe(409);
    expect((await api().delete(`/api/v1/templates/${sys.id}`).set('Cookie', owner.cookie)).status).toBe(409);
  });

  it('aislamiento por businessId: otro negocio no la ve ni la edita (404)', async () => {
    expect((await api().get(`/api/v1/templates/${id}`).set('Cookie', other.cookie)).status).toBe(404);
    expect((await api().patch(`/api/v1/templates/${id}`).set('Cookie', other.cookie).send({ version: 2, headerRow: 1 })).status).toBe(404);
    expect((await api().delete(`/api/v1/templates/${id}`).set('Cookie', other.cookie)).status).toBe(404);
    const list = await api().get('/api/v1/templates').set('Cookie', other.cookie);
    expect(list.body.data.some((t: { id: string }) => t.id === id)).toBe(false);
  });

  it('ID mal formado → 400; borrar → 204 y luego 404', async () => {
    expect((await api().get('/api/v1/templates/no-es-id').set('Cookie', owner.cookie)).status).toBe(400);
    expect((await api().delete(`/api/v1/templates/${id}`).set('Cookie', owner.cookie)).status).toBe(204);
    expect((await api().get(`/api/v1/templates/${id}`).set('Cookie', owner.cookie)).status).toBe(404);
  });
});
