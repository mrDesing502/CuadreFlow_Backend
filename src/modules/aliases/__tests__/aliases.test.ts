import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { errorHandler } from '../../../lib/http/errorHandler.js';
import type { Role } from '../../users/users.model.js';
import { AliasModel } from '../aliases.model.js';
import { aliasesRoutes } from '../aliases.routes.js';
import { learn, unlearn } from '../aliases.service.js';

// aliasesRoutes() aún no está montado en app.ts: se prueba en una app mínima con auth simulada.
const BIZ = '6760a0000000000000000a01';
const OTHER = '6760a0000000000000000a02';
const USER = '6760a0000000000000000b01';

let ctx: TestContext;
const appFor = (role: Role, businessId = BIZ) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { userId: USER, businessId, role, sessionToken: 't' };
    next();
  });
  app.use('/aliases', aliasesRoutes());
  app.use(errorHandler);
  return app;
};

beforeAll(async () => {
  ctx = await setupTestApp();
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await AliasModel.deleteMany({});
});

describe('aliases API', () => {
  it('POST crea manual con firmas normalizadas; duplicado 409; sin texto 400; reviewer 403', async () => {
    const owner = appFor('owner');
    const res = await request(owner).post('/aliases').send({ bankRef: 'Pago Tarjeta 123456 Visanet', salesRef: 'visanet sucursal' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ source: 'manual', hits: 1, rejects: 0, usable: true });
    expect(res.body.data.bankRef).not.toMatch(/\d{4}/);
    expect((await request(owner).post('/aliases').send({ bankRef: 'Pago Tarjeta 123456 Visanet', salesRef: 'visanet sucursal' })).status).toBe(409);
    expect((await request(owner).post('/aliases').send({ bankRef: '123456', salesRef: 'abc' })).status).toBe(400);
    expect((await request(owner).post('/aliases').send({ bankRef: 'a', salesRef: 'b', extra: 1 })).status).toBe(400);
    expect((await request(appFor('reviewer')).post('/aliases').send({ bankRef: 'x', salesRef: 'y' })).status).toBe(403);
  });

  it('GET pagina por cursor, filtra por q (escapado) y aísla por negocio', async () => {
    const owner = appFor('owner');
    for (let i = 0; i < 5; i++) await AliasModel.create({ businessId: BIZ, bankSig: `BANCO ${'A'.repeat(i + 1)}`, salesSig: 'VENTA', hits: 1 });
    await AliasModel.create({ businessId: OTHER, bankSig: 'BANCO AJENO', salesSig: 'VENTA', hits: 1 });
    const p1 = await request(owner).get('/aliases?limit=2');
    expect(p1.body.data.items).toHaveLength(2);
    expect(p1.body.data.nextCursor).toBeTruthy();
    const p2 = await request(owner).get(`/aliases?limit=2&cursor=${p1.body.data.nextCursor}`);
    const p3 = await request(owner).get(`/aliases?limit=2&cursor=${p2.body.data.nextCursor}`);
    const ids = [...p1.body.data.items, ...p2.body.data.items, ...p3.body.data.items].map((a: { id: string }) => a.id);
    expect(new Set(ids).size).toBe(5);
    expect(p3.body.data.nextCursor).toBeNull();
    expect((await request(owner).get('/aliases?q=aaa')).body.data.items).toHaveLength(3);
    expect((await request(owner).get('/aliases?q=.*')).status).toBe(200); // la q se pliega a [A-Z0-9]: sin regex posible
    expect((await request(owner).get('/aliases?cursor=zzz')).status).toBe(400);
    expect((await request(owner).get('/aliases?limit=500')).status).toBe(400);
    expect((await request(appFor('reviewer')).get('/aliases')).status).toBe(200);
  });

  it('DELETE: 204, 404 si es de otro negocio, 403 reviewer', async () => {
    const a = await AliasModel.create({ businessId: BIZ, bankSig: 'X', salesSig: 'Y', hits: 1 });
    expect((await request(appFor('reviewer')).delete(`/aliases/${a._id}`)).status).toBe(403);
    expect((await request(appFor('owner', OTHER)).delete(`/aliases/${a._id}`)).status).toBe(404);
    expect((await request(appFor('owner')).delete(`/aliases/${a._id}`)).status).toBe(204);
    expect(await AliasModel.countDocuments({})).toBe(0);
  });

  it('learn / unlearn (con y sin sesión)', async () => {
    await learn({ businessId: BIZ, bankSig: 'B', salesSig: 'S', matchId: '6760a0000000000000000c01' });
    await learn({ businessId: BIZ, bankSig: 'B', salesSig: 'S' });
    let a = await AliasModel.findOne({ bankSig: 'B' }).lean();
    expect(a).toMatchObject({ hits: 2, rejects: 0, source: 'learned' });
    expect(a?.lastUsedAt).toBeTruthy();
    await mongoose.connection.transaction(async (session) => {
      await unlearn({ businessId: BIZ, bankSig: 'B', salesSig: 'S', session });
    });
    await unlearn({ businessId: BIZ, bankSig: 'NO', salesSig: 'EXISTE' });
    a = await AliasModel.findOne({ bankSig: 'B' }).lean();
    expect(a?.rejects).toBe(1);
    expect(await AliasModel.countDocuments({})).toBe(1);
  });
});
