import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type * as BlobSdk from '@vercel/blob';
import { issueSignedToken } from '@vercel/blob';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../../app.js';
import { bankCsv, buildXlsx } from '../../../../test/fixtures.js';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { BlobDirectUploads } from '../../../lib/storage/direct.js';
import { BlobStorage, DiskStorage } from '../../../lib/storage/index.js';
import { PeriodModel } from '../../periods/periods.model.js';
import { TemplateModel } from '../../templates/templates.model.js';
import { ImportModel } from '../imports.model.js';

/** Vercel Blob en memoria: `size` permite simular lo que informaría `head` sin crear 20 MB. */
const blobs = vi.hoisted(() => new Map<string, { data: Buffer; contentType: string; size?: number }>());

vi.mock('@vercel/blob', async (importOriginal) => {
  const orig = await importOriginal<typeof BlobSdk>();
  const { Readable: R } = await import('node:stream');
  const { buffer: toBuf } = await import('node:stream/consumers');
  return {
    ...orig,
    put: vi.fn(async (pathname: string, body: Buffer | Readable, opts: { contentType?: string }) => {
      const data = Buffer.isBuffer(body) ? body : await toBuf(body);
      blobs.set(pathname, { data, contentType: opts.contentType ?? 'application/octet-stream' });
      return { pathname };
    }),
    get: vi.fn(async (pathname: string) => {
      const b = blobs.get(pathname);
      if (!b) return null;
      return { statusCode: 200, stream: R.toWeb(R.from([b.data])), blob: { size: b.data.length } };
    }),
    head: vi.fn(async (pathname: string) => {
      const b = blobs.get(pathname);
      if (!b) throw new orig.BlobNotFoundError();
      return { pathname, size: b.size ?? b.data.length, contentType: b.contentType };
    }),
    del: vi.fn(async (pathname: string) => {
      blobs.delete(pathname);
    }),
    list: vi.fn(async () => ({ blobs: [], hasMore: false })),
    // Delegación falsa con el formato real; `presignUrl` es el del SDK.
    issueSignedToken: vi.fn(async (o: { pathname: string; operations: string[]; validUntil: number }) => {
      const payload = Buffer.from(JSON.stringify({ storeId: 'store_tiendaprueba', ...o, token: undefined }));
      return {
        delegationToken: `${payload.toString('base64url')}.firma`,
        clientSigningToken: 'firma-de-prueba',
        validUntil: o.validUntil,
      };
    }),
  };
});

const RW_TOKEN = 'vercel_blob_rw_tiendaprueba_secreto-de-prueba-123';
const log = pino({ level: 'silent' });

let ctx: TestContext;
let blobApp: TestContext['app'];
let owner: { cookie: string; businessId: string; userId: string };
let owner2: { cookie: string; businessId: string; userId: string };
let reviewer: { cookie: string };
let other: { cookie: string; businessId: string };
let csvTpl = '';
let xlsxTpl = '';

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  const exportsDir = await mkdtemp(join(tmpdir(), 'cf-exports-'));
  blobApp = createApp({
    env: ctx.env,
    logger: log,
    redis: ctx.redis,
    queues: ctx.queues,
    storage: { uploads: new BlobStorage('uploads', RW_TOKEN), exports: new DiskStorage(exportsDir), init: async () => undefined },
    directUploads: new BlobDirectUploads('uploads', RW_TOKEN),
  });
  owner = await createAndLogin(ctx.app, { email: 'dueno@d.com', role: 'owner' });
  owner2 = await createAndLogin(ctx.app, { email: 'socio@d.com', role: 'owner', businessId: owner.businessId });
  reviewer = await createAndLogin(ctx.app, { email: 'contador@d.com', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@d.com', role: 'owner', businessId: '6760a0000000000000000c99' });
  for (const t of await TemplateModel.find({ scope: 'system' }).lean()) {
    if (t.name === 'Banco genérico CSV — débito/crédito') csvTpl = t._id.toString();
    if (t.name === 'Banco genérico XLSX — débito/crédito') xlsxTpl = t._id.toString();
  }
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(() => {
  blobs.clear();
});

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const tokenBody = (extra: Record<string, unknown> = {}) => ({
  source: 'bank',
  templateId: csvTpl,
  periodKey: '2026-12',
  fileName: 'estado dic.csv',
  contentType: 'text/csv',
  size: 1000,
  ...extra,
});
const askToken = (cookie: string | undefined, body: Record<string, unknown> = tokenBody(), app = blobApp) => {
  const req = request(app).post('/api/v1/imports/direct/token');
  if (cookie) void req.set('Cookie', cookie);
  return req.send(body);
};
const register = (cookie: string | undefined, pathname: string, extra: Record<string, unknown> = {}, app = blobApp) => {
  const req = request(app).post('/api/v1/imports/direct');
  if (cookie) void req.set('Cookie', cookie);
  return req.send({ source: 'bank', templateId: csvTpl, periodKey: '2026-12', fileName: 'estado dic.csv', pathname, ...extra });
};
/** Pide permiso y "sube" el contenido al Blob simulado, como haría el navegador con el token. */
const uploadDirect = async (
  cookie: string,
  data: Buffer | string,
  opts: { fileName?: string; contentType?: string; templateId?: string; size?: number } = {},
) => {
  const fileName = opts.fileName ?? 'estado dic.csv';
  const contentType = opts.contentType ?? 'text/csv';
  const res = await askToken(cookie, tokenBody({ fileName, contentType, templateId: opts.templateId ?? csvTpl }));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const pathname = res.body.data.pathname as string;
  blobs.set(pathname, { data: Buffer.isBuffer(data) ? data : Buffer.from(data), contentType, ...(opts.size ? { size: opts.size } : {}) });
  return pathname;
};
const csv = (desc: string) => bankCsv([['03/12/2026', desc, 'REF1', '', '10.00']]);

describe('con STORAGE_DRIVER=disk', () => {
  it('las dos rutas responden 409 DIRECT_UPLOAD_DISABLED y el multipart sigue igual', async () => {
    const t = await askToken(owner.cookie, tokenBody(), ctx.app);
    expect(t.status).toBe(409);
    expect(t.body.error.code).toBe('DIRECT_UPLOAD_DISABLED');
    const r = await register(owner.cookie, 'uploads/x', {}, ctx.app);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('DIRECT_UPLOAD_DISABLED');
    const multipart = await request(ctx.app)
      .post('/api/v1/imports')
      .set('Cookie', owner.cookie)
      .field('source', 'bank')
      .field('templateId', csvTpl)
      .field('periodKey', '2026-12')
      .attach('file', Buffer.from(csv('multipart en disco')), { filename: 'm.csv', contentType: 'text/csv' });
    expect(multipart.status).toBe(202);
  });
});

describe('POST /imports/direct/token', () => {
  it('sin sesión 401; reviewer 403; origen ajeno 403', async () => {
    expect((await askToken(undefined)).status).toBe(401);
    expect((await register(undefined, 'uploads/x')).status).toBe(401);
    const r = await askToken(reviewer.cookie);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
    expect((await register(reviewer.cookie, 'uploads/x')).status).toBe(403);
    const evil = await request(blobApp)
      .post('/api/v1/imports/direct/token')
      .set('Cookie', owner.cookie)
      .set('Origin', 'https://malo.example')
      .send(tokenBody());
    expect(evil.status).toBe(403);
  });

  it('período o plantilla de otro negocio → 404; cuerpo inválido → 400', async () => {
    const p = await PeriodModel.create({ businessId: other.businessId, key: '2026-11', startsAt: new Date(), endsAt: new Date() });
    const body = tokenBody({ periodId: p._id.toString() });
    delete (body as { periodKey?: string }).periodKey;
    expect((await askToken(owner.cookie, body)).status).toBe(404);
    expect((await askToken(owner.cookie, tokenBody({ templateId: '6760a0000000000000000abc' }))).status).toBe(404);
    expect((await askToken(owner.cookie, tokenBody({ pathname: 'uploads/mio.csv' }))).status).toBe(400);
    expect((await askToken(owner.cookie, tokenBody({ size: 0 }))).status).toBe(400);
  });

  it('tipo no permitido → 415; más de 20 MB → 413', async () => {
    for (const extra of [{ fileName: 'x.exe' }, { fileName: 'x.xlsm' }, { contentType: 'application/x-msdownload' }]) {
      const res = await askToken(owner.cookie, tokenBody(extra));
      expect(res.status, JSON.stringify(extra)).toBe(415);
      expect(res.body.error.code).toBe('UNSUPPORTED_FILE');
    }
    const big = await askToken(owner.cookie, tokenBody({ size: 20 * 1024 * 1024 + 1 }));
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe('FILE_TOO_LARGE');
    const tpl = await askToken(owner.cookie, tokenBody({ fileName: 'x.xlsx', contentType: XLSX_MIME }));
    expect(tpl.status).toBe(422); // plantilla CSV con archivo .xlsx
  });

  it.each([
    ['con token RW', RW_TOKEN],
    ['con OIDC (sin token)', undefined],
  ])('URL de PUT de un solo objeto %s: ruta del servidor, 20 MB, tipos, 5 min, sin sobrescribir', async (_n, rw) => {
    const app = createApp({
      env: ctx.env,
      logger: log,
      redis: ctx.redis,
      queues: ctx.queues,
      directUploads: new BlobDirectUploads('uploads', rw),
    });
    vi.mocked(issueSignedToken).mockClear();
    const before = Date.now();
    const res = await askToken(owner.cookie, tokenBody(), app);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const period = await PeriodModel.findOne({ businessId: owner.businessId, key: '2026-12' }).lean().orFail();
    const { pathname, uploadUrl, method, headers, validUntil } = res.body.data;
    expect(Object.keys(res.body.data).sort()).toEqual(['headers', 'method', 'pathname', 'uploadUrl', 'validUntil']);
    expect(pathname).toMatch(new RegExp(`^uploads/d-${owner.userId}-${period._id.toString()}-[0-9a-f-]{36}\\.csv$`));
    expect(method).toBe('PUT');
    expect(headers).toEqual({
      'x-api-version': '13',
      'x-content-type': 'text/csv',
      'x-vercel-blob-access': 'private',
      'x-vercel-blob-store-id': 'tiendaprueba',
    });
    const url = new URL(uploadUrl as string);
    expect(`${url.origin}${url.pathname}`).toBe('https://vercel.com/api/blob/');
    expect(url.searchParams.get('pathname')).toBe(pathname);
    expect(url.searchParams.get('vercel-blob-maximum-size-in-bytes')).toBe(String(20 * 1024 * 1024));
    expect(url.searchParams.get('vercel-blob-allow-overwrite')).toBe('false');
    expect(url.searchParams.get('vercel-blob-add-random-suffix')).toBe('false');
    expect(url.searchParams.get('vercel-blob-ttl-days')).toBe('1');
    expect(url.searchParams.get('vercel-blob-allowed-content-types')).toContain('text/csv');
    expect(url.searchParams.get('vercel-blob-allowed-content-types')).not.toContain('application/x-msdownload');
    expect(issueSignedToken).toHaveBeenCalledWith(
      expect.objectContaining({ pathname, operations: ['put'], validUntil, maximumSizeInBytes: 20 * 1024 * 1024 }),
    );
    expect(vi.mocked(issueSignedToken).mock.calls[0]?.[0].token).toBe(rw);
    expect(validUntil).toBeGreaterThan(before);
    expect(validUntil).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    expect(JSON.stringify(res.body)).not.toContain('secreto-de-prueba');
  });
});

describe('POST /imports/direct', () => {
  it('caso feliz: 202, import en cola con copia UUID y el blob subido se borra', async () => {
    const pathname = await uploadDirect(owner.cookie, csv('feliz'));
    const res = await register(owner.cookie, pathname);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const { importId, jobId } = res.body.data;
    expect(res.headers.location).toBe(`/api/v1/jobs/${jobId}`);
    const imp = await ImportModel.findById(importId).lean().orFail();
    expect(imp).toMatchObject({ status: 'queued', fileName: 'estado dic.csv', fileType: 'csv', source: 'bank' });
    expect(imp.storedName).toMatch(/^[0-9a-f-]{36}$/);
    expect(blobs.has(`uploads/${imp.storedName}`)).toBe(true);
    expect(blobs.has(pathname)).toBe(false);
  });

  it('el mismo pathname no se registra dos veces → 409', async () => {
    const pathname = await uploadDirect(owner.cookie, csv('doble'));
    const data = blobs.get(pathname);
    expect((await register(owner.cookie, pathname)).status).toBe(202);
    if (data) blobs.set(pathname, data); // aunque el blob reapareciera
    const again = await register(owner.cookie, pathname);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CONFLICT');
  });

  it('pathname de otro usuario, de otro período o fuera del prefijo → rechazado sin tocar el blob', async () => {
    const pathname = await uploadDirect(owner.cookie, csv('ajeno'));
    const stolen = await register(owner2.cookie, pathname);
    expect(stolen.status).toBe(403);
    const otherBiz = await register(other.cookie, pathname);
    expect(otherBiz.status).toBe(403);
    const otherPeriod = await register(owner.cookie, pathname, { periodKey: '2026-10' });
    expect(otherPeriod.status).toBe(403);
    const foreign = await PeriodModel.findOne({ businessId: other.businessId }).lean().orFail();
    const foreignPeriod = await register(owner.cookie, pathname, { periodKey: undefined, periodId: foreign._id.toString() });
    expect(foreignPeriod.status).toBe(404);
    for (const bad of ['exports/x.csv', '../uploads/a', `uploads/${pathname.slice(8, -4)}.xlsx/../a`, 'uploads/0b7c8c1e-6b55-4f9e-8b0a-1c2d3e4f5a6b']) {
      expect((await register(owner.cookie, bad)).status, bad).toBe(400);
    }
    expect((await register(owner.cookie, pathname, { fileName: 'x.xlsx' })).status).toBe(400);
    expect(blobs.has(pathname)).toBe(true);
    expect((await register(owner.cookie, pathname)).status).toBe(202); // el dueño sí puede
  });

  it('xlsx con macros → 415 y el blob se borra', async () => {
    const vba = await buildXlsx([['Fecha']], { extraEntries: [{ name: 'xl/vbaProject.bin', data: Buffer.from('x') }] });
    const pathname = await uploadDirect(owner.cookie, vba, { fileName: 'macro.xlsx', contentType: XLSX_MIME, templateId: xlsxTpl });
    const res = await register(owner.cookie, pathname, { fileName: 'macro.xlsx', templateId: xlsxTpl });
    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('UNSUPPORTED_FILE');
    expect(blobs.has(pathname)).toBe(false);
    expect(await ImportModel.countDocuments({ fileName: 'macro.xlsx' })).toBe(0);
  });

  it('ejecutable renombrado a .csv → 415 y borrado', async () => {
    const exe = Buffer.concat([Buffer.from('MZ\x90\x00'), Buffer.alloc(512, 1)]);
    const pathname = await uploadDirect(owner.cookie, exe, { fileName: 'malo.csv' });
    const res = await register(owner.cookie, pathname, { fileName: 'malo.csv' });
    expect(res.status).toBe(415);
    expect(blobs.has(pathname)).toBe(false);
  });

  it('head con más de 20 MB → 413; tipo no permitido → 415; en ambos se borra', async () => {
    const big = await uploadDirect(owner.cookie, csv('grande'), { size: 20 * 1024 * 1024 + 1 });
    const r1 = await register(owner.cookie, big);
    expect(r1.status).toBe(413);
    expect(r1.body.error.code).toBe('FILE_TOO_LARGE');
    expect(blobs.has(big)).toBe(false);

    const odd = await uploadDirect(owner.cookie, csv('tipo raro'));
    const entry = blobs.get(odd);
    if (entry) entry.contentType = 'application/x-msdownload';
    const r2 = await register(owner.cookie, odd);
    expect(r2.status).toBe(415);
    expect(blobs.has(odd)).toBe(false);
  });

  it('subida inexistente → 404', async () => {
    const t = await askToken(owner.cookie);
    const res = await register(owner.cookie, t.body.data.pathname as string);
    expect(res.status).toBe(404);
  });

  it('archivo ya importado por multipart → 409 DUPLICATE_FILE y el blob se borra', async () => {
    const content = csv('duplicado');
    const first = await request(blobApp)
      .post('/api/v1/imports')
      .set('Cookie', owner.cookie)
      .field('source', 'bank')
      .field('templateId', csvTpl)
      .field('periodKey', '2026-12')
      .attach('file', Buffer.from(content), { filename: 'd.csv', contentType: 'text/csv' });
    expect(first.status).toBe(202);
    const pathname = await uploadDirect(owner.cookie, content);
    const res = await register(owner.cookie, pathname);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DUPLICATE_FILE');
    expect(blobs.has(pathname)).toBe(false);
  });

  it('rate limit: el permiso comparte el cupo de subidas por usuario → 429', async () => {
    const u = await createAndLogin(ctx.app, { email: 'rl@d.com', role: 'owner', businessId: owner.businessId });
    const limited = createApp({
      env: { ...ctx.env, UPLOAD_RATE_LIMIT_MAX: 1 },
      logger: log,
      redis: ctx.redis,
      queues: ctx.queues,
      directUploads: new BlobDirectUploads('uploads', RW_TOKEN),
    });
    expect((await askToken(u.cookie, tokenBody(), limited)).status).toBe(201);
    expect((await askToken(u.cookie, tokenBody(), limited)).status).toBe(429);
  });
});
