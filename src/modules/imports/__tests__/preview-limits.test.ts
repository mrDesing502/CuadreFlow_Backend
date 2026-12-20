import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeBigSharedStringsXlsx } from '../../../../test/bigXlsx.js';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { createGate } from '../previewGate.js';

let ctx: TestContext;
let owner: { cookie: string };
let dir: string;

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@t.com', role: 'owner' });
  dir = await mkdtemp(join(tmpdir(), 'cf-big-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await ctx.close();
});

describe('preview: tope de descompresión', () => {
  it('rechaza con un mensaje claro un xlsx que descomprime más de 40 MB', async () => {
    const path = join(dir, 'big.xlsx');
    await writeBigSharedStringsXlsx(path, 45);
    const res = await request(ctx.app)
      .post('/api/v1/imports/preview')
      .set('Cookie', owner.cookie)
      .attach('file', path, { filename: 'big.xlsx', contentType: 'application/octet-stream' });
    expect(res.status).toBe(413);
    expect(res.body.error.message).toMatch(/demasiado grande/i);
    expect(res.body.error.message).toMatch(/40 MB/);
  }, 60_000);

  it('acepta un xlsx de textos bajo el tope', async () => {
    const path = join(dir, 'ok.xlsx');
    await writeBigSharedStringsXlsx(path, 8);
    const res = await request(ctx.app)
      .post('/api/v1/imports/preview')
      .set('Cookie', owner.cookie)
      .attach('file', path, { filename: 'ok.xlsx', contentType: 'application/octet-stream' });
    expect(res.status).toBe(200);
  }, 60_000);
});

describe('preview: una a la vez', () => {
  it('la segunda espera y, si no se libera a tiempo, recibe 503', async () => {
    const gate = createGate({ waitMs: 50 });
    const release = await gate.acquire();
    await expect(gate.acquire()).rejects.toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
    release();
    const again = await gate.acquire();
    again();
  });

  it('una espera breve entra en cuanto se libera', async () => {
    const gate = createGate({ waitMs: 1000 });
    const release = await gate.acquire();
    const second = gate.acquire();
    setTimeout(release, 20);
    const r2 = await second;
    r2();
  });

  it('liberar dos veces no abre un segundo cupo', async () => {
    const gate = createGate({ waitMs: 30 });
    const release = await gate.acquire();
    release();
    release();
    const r = await gate.acquire();
    await expect(gate.acquire()).rejects.toMatchObject({ status: 503 });
    r();
  });
});
