import { readdir } from 'node:fs/promises';
import mongoose from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../../app.js';
import { createRedis } from '../../../lib/queue/redis.js';
import { escapeFormula } from '../../../lib/files/formula.js';
import { bankCsv, buildXlsx, serialOf } from '../../../../test/fixtures.js';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { createNormalizeProcessor } from '../../../workers/normalize/processor.js';
import { transactionsRepo } from '../../transactions/transactions.repo.js';
import { TransactionModel } from '../../transactions/transactions.model.js';
import { ImportModel } from '../imports.model.js';
import { PeriodModel } from '../../periods/periods.model.js';
import { TemplateModel } from '../../templates/templates.model.js';
import { DiskStorage } from '../../../lib/storage/index.js';

let ctx: TestContext;
let owner: { cookie: string; businessId: string };
let reviewer: { cookie: string };
let other: { cookie: string };
const tplIds: Record<string, string> = {};
const log = pino({ level: 'silent' });

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@t.com', role: 'owner' });
  reviewer = await createAndLogin(ctx.app, { email: 'contador@t.com', role: 'reviewer', businessId: owner.businessId });
  other = await createAndLogin(ctx.app, { email: 'otro@t.com', role: 'owner', businessId: '6760a0000000000000000b99' });
  for (const t of await TemplateModel.find({ scope: 'system' }).lean()) tplIds[t.name] = t._id.toString();
});
afterAll(async () => {
  await ctx.close();
});

const BANK_CSV = 'Banco genérico CSV — débito/crédito';
const BANK_XLSX = 'Banco genérico XLSX — débito/crédito';

const rows: [string, string, string, string, string][] = [
  ['01/12/2026', 'DEPOSITO VISANET LOTE 004512', 'No.000452311', '', '1,234.50'],
  ['02/12/2026', 'Pago proveedor Distrib. El Sol', 'CHQ 0012', '500.00', ''],
  ['02/12/2026', 'Venta caja', '', '', '50.00'],
  ['02/12/2026', 'Venta caja', '', '', '50.00'], // duplicada en el archivo (legítima)
  ['30/11/2026', 'Fuera del período', 'TRF 9988', '', '10.00'],
  ['31/02/2026', 'Fecha imposible', '', '', '1.00'],
];

const upload = (cookie: string, data: Buffer | string, filename: string, fields: Record<string, string>, app = ctx.app) => {
  const req = request(app).post('/api/v1/imports').set('Cookie', cookie);
  for (const [k, v] of Object.entries(fields)) void req.field(k, v);
  return req.attach('file', Buffer.isBuffer(data) ? data : Buffer.from(data), { filename, contentType: 'text/csv' });
};
const bankFields = (extra: Record<string, string> = {}) => ({
  source: 'bank',
  templateId: tplIds[BANK_CSV] ?? '',
  periodKey: '2026-12',
  ...extra,
});
const files = async () => (await readdir(ctx.uploadDir)).sort();

const processor = (maxRows = 200_000) => createNormalizeProcessor({ log, uploads: new DiskStorage(ctx.uploadDir), maxRows });
const fakeJob = (importId: string, attemptsMade = 0, attempts = 3) =>
  ({
    id: `normalize-${importId}`,
    data: { importId },
    attemptsMade,
    opts: { attempts },
    updateProgress: async () => undefined,
  }) as unknown as Job;
const run = (importId: string, opts: { maxRows?: number; attemptsMade?: number } = {}) =>
  processor(opts.maxRows)(fakeJob(importId, opts.attemptsMade ?? 0), undefined);
const getImport = (id: string) => ImportModel.findById(id).lean().orFail();

describe('POST /imports + worker real + GET /jobs/:id', () => {
  let importId = '';
  let jobId = '';

  it('acepta el CSV: 202, Location al job, archivo guardado con nombre UUID', async () => {
    const res = await upload(owner.cookie, bankCsv(rows), '../../etc/estado dic.csv', bankFields());
    expect(res.status).toBe(202);
    ({ importId, jobId } = res.body.data);
    expect(jobId).toBe(`normalize-${importId}`);
    expect(res.headers.location).toBe(`/api/v1/jobs/${jobId}`);
    const imp = await getImport(importId);
    expect(imp).toMatchObject({ status: 'queued', fileName: 'estado dic.csv', fileType: 'csv', source: 'bank' });
    expect(await files()).toEqual([imp.storedName]);
    expect(imp.storedName).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('el worker BullMQ normaliza y GET /jobs/:id refleja el estado', async () => {
    const conn = createRedis(ctx.env.REDIS_URL, { forBullmq: true });
    const worker = new Worker('normalize', processor(), { connection: conn, autorun: false });
    const done = new Promise<void>((resolve, reject) => {
      worker.on('completed', (job) => job.id === jobId && resolve());
      worker.on('failed', (job, err) => job?.id === jobId && reject(err));
    });
    void worker.run();
    await done;
    await worker.close();
    await conn.quit();

    const job = await request(ctx.app).get(`/api/v1/jobs/${jobId}`).set('Cookie', reviewer.cookie);
    expect(job.status).toBe(200);
    expect(job.body.data).toMatchObject({ id: jobId, queue: 'normalize', state: 'completed', resourceId: importId, failedReason: null });

    const imp = await request(ctx.app).get(`/api/v1/imports/${importId}`).set('Cookie', owner.cookie);
    expect(imp.body.data).toMatchObject({
      status: 'done',
      stats: { rows: 6, inserted: 5, dupInFile: 1, dupCrossImport: 0, outOfPeriod: 1, rejected: 1 },
      currencies: ['GTQ'],
    });
    expect(imp.body.data.errors).toEqual([{ row: 7, code: 'DATE_INVALID', message: expect.any(String) }]);
    expect(await files()).toEqual([]); // crudo borrado al terminar

    const txs = await TransactionModel.find({ importId }).sort({ rowNo: 1 }).lean();
    expect(txs).toHaveLength(5);
    expect(txs[0]).toMatchObject({ businessId: expect.anything(), amountCents: 123450, refNums: ['452311', '4512'], processor: 'VISANET', channel: 'card' });
    expect(txs[1]).toMatchObject({ amountCents: -50000 });
    expect(txs[3]?.dup).toEqual({ inFile: true });
    expect(txs[4]?.outOfPeriod).toBe(true);
    expect(txs.every((t) => t.businessId.toString() === owner.businessId)).toBe(true);
    expect(new Set(txs.map((t) => t.rowHash.toString('hex'))).size).toBe(5);
  });

  it('otro negocio no ve ni el import ni el job (404)', async () => {
    expect((await request(ctx.app).get(`/api/v1/imports/${importId}`).set('Cookie', other.cookie)).status).toBe(404);
    expect((await request(ctx.app).get(`/api/v1/jobs/${jobId}`).set('Cookie', other.cookie)).status).toBe(404);
    expect((await request(ctx.app).get('/api/v1/jobs/normalize-zzz').set('Cookie', owner.cookie)).status).toBe(400);
    expect((await request(ctx.app).get(`/api/v1/jobs/match-${importId}-${importId}`).set('Cookie', owner.cookie)).status).toBe(404);
    expect((await request(ctx.app).get(`/api/v1/jobs/${jobId}`)).status).toBe(401);
  });

  it('el mismo archivo otra vez → 409 DUPLICATE_FILE y no deja crudo', async () => {
    const res = await upload(reviewer.cookie, bankCsv(rows), 'otra-vez.csv', bankFields());
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'DUPLICATE_FILE', details: [{ path: 'importId', message: importId }] });
    expect(await files()).toEqual([]);
  });

  it('idempotencia: re-ejecutar o reanudar tras un fallo a mitad no duplica filas', async () => {
    // Import nuevo que solapa con el anterior (mismas filas + una extra).
    const csv = bankCsv([...rows, ['05/12/2026', 'Extra', '', '', '1.00']]);
    const res = await upload(owner.cookie, csv, 'reintento.csv', bankFields());
    const id2 = res.body.data.importId as string;
    await run(id2);
    const firstCount = await TransactionModel.countDocuments({ importId: id2 });
    // Simula un worker que murió: se borran filas, el import vuelve a `processing` y el archivo sigue ahí.
    const imp = await getImport(id2);
    await ImportModel.updateOne({ _id: id2 }, { $set: { status: 'processing' } });
    await TransactionModel.deleteMany({ importId: id2, rowNo: mongoose.trusted({ $gt: 4 }) });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(`${ctx.uploadDir}/${imp.storedName}`, csv);
    await run(id2);
    expect(await TransactionModel.countDocuments({ importId: id2 })).toBe(firstCount);
    // Duplicados entre imports: las filas que ya estaban en el primer import quedan marcadas.
    const after = await getImport(id2);
    expect(after.stats?.dupCrossImport).toBe(4);
    const marked = await TransactionModel.countDocuments({ importId: id2, 'dup.ofTxId': mongoose.trusted({ $exists: true }) });
    expect(marked).toBe(4);
  });
});

describe('validaciones y aislamiento del POST', () => {
  it('campos inválidos → 400 y el crudo se borra', async () => {
    const cases: Record<string, string>[] = [
      { source: 'bank', templateId: tplIds[BANK_CSV] ?? '' },
      bankFields({ periodId: '6760a0000000000000000012' }),
      bankFields({ source: 'otro' }),
      bankFields({ extra: 'x' }),
      bankFields({ source: 'sales' }),
    ];
    for (const f of cases) {
      const res = await upload(owner.cookie, bankCsv([rows[0] ?? ['', '', '', '', '']]), `v${Math.random()}.csv`, f);
      expect(res.status, JSON.stringify(f)).toBe(400);
    }
    expect(await files()).toEqual([]);
  });

  it('plantilla o período de otro negocio → 404; período cerrado → 409', async () => {
    const csv = bankCsv([['03/12/2026', 'x', '', '', '7.00']]);
    expect((await upload(owner.cookie, csv, 'a.csv', bankFields({ templateId: '6760a0000000000000000abc' }))).status).toBe(404);
    const p = await PeriodModel.create({
      businessId: '6760a0000000000000000b99',
      key: '2026-12',
      startsAt: new Date(),
      endsAt: new Date(),
    });
    const r404 = await upload(owner.cookie, csv, 'b.csv', { source: 'bank', templateId: tplIds[BANK_CSV] ?? '', periodId: p._id.toString() });
    expect(r404.status).toBe(404);
    await PeriodModel.updateOne({ businessId: owner.businessId, key: '2026-12' }, { $set: { status: 'closed' } });
    const closed = await upload(owner.cookie, csv, 'c.csv', bankFields());
    expect(closed.status).toBe(409);
    expect(closed.body.error.code).toBe('PERIOD_CLOSED');
    await PeriodModel.updateOne({ businessId: owner.businessId, key: '2026-12' }, { $set: { status: 'open' } });
    expect(await files()).toEqual([]);
  });

  it('sin sesión → 401 antes de aceptar el archivo', async () => {
    const res = await request(ctx.app).post('/api/v1/imports').attach('file', Buffer.from('a'), 'x.csv');
    expect(res.status).toBe(401);
    expect(await files()).toEqual([]);
  });
});

describe('tests de abuso (04, requisito 10)', () => {
  it('.exe renombrado a .csv → 415', async () => {
    const exe = Buffer.concat([Buffer.from('MZ\x90\x00'), Buffer.alloc(512, 1)]);
    const res = await upload(owner.cookie, exe, 'malo.csv', bankFields());
    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('UNSUPPORTED_FILE');
  });

  it('extensión no permitida o texto con extensión .xlsx → 415', async () => {
    expect((await upload(owner.cookie, 'a,b', 'x.exe', bankFields())).status).toBe(415);
    expect((await upload(owner.cookie, 'a,b', 'x.xlsm', bankFields())).status).toBe(415);
    const fake = await upload(owner.cookie, bankCsv(rows), 'falso.xlsx', bankFields({ templateId: tplIds[BANK_XLSX] ?? '' }));
    expect(fake.status).toBe(415);
  });

  it('zip bomb disfrazado de .xlsx → 415 sin descomprimir', async () => {
    const bomb = await buildXlsx([['Fecha']], {
      extraEntries: [{ name: 'xl/worksheets/sheet2.xml', data: Buffer.alloc(30 * 1024 * 1024, 0x20) }],
    });
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const res = await upload(owner.cookie, bomb, 'bomba.xlsx', bankFields({ templateId: tplIds[BANK_XLSX] ?? '' }));
    expect(res.status).toBe(415);
    expect(res.body.error.message).toMatch(/compresión|tamaño/);
  });

  it('archivo enorme → 413 FILE_TOO_LARGE y sin restos en disco', async () => {
    const small = createApp({ env: { ...ctx.env, MAX_UPLOAD_MB: 1 }, logger: log, redis: ctx.redis, queues: ctx.queues });
    const big = Buffer.alloc(2 * 1024 * 1024, 0x61);
    const res = await upload(owner.cookie, big, 'grande.csv', bankFields(), small);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('FILE_TOO_LARGE');
    expect(await files()).toEqual([]);
  });

  it('rate limit de subidas por usuario → 429', async () => {
    const u = await createAndLogin(ctx.app, { email: 'rl@t.com', role: 'owner', businessId: owner.businessId });
    const limited = createApp({ env: { ...ctx.env, UPLOAD_RATE_LIMIT_MAX: 1 }, logger: log, redis: ctx.redis, queues: ctx.queues });
    await upload(u.cookie, 'x', 'a.exe', bankFields(), limited);
    const res = await upload(u.cookie, 'x', 'a.exe', bankFields(), limited);
    expect(res.status).toBe(429);
  });

  it('CSV con fórmulas: se importa como texto y el helper del export lo neutraliza', async () => {
    const csv = bankCsv([['04/12/2026', '=HYPERLINK("http://evil","clic")', '@SUM(A1)', '', '9.99']]);
    const res = await upload(owner.cookie, csv, 'formulas.csv', bankFields());
    expect(res.status).toBe(202);
    await run(res.body.data.importId);
    const tx = await TransactionModel.findOne({ importId: res.body.data.importId }).lean().orFail();
    expect(tx.description).toBe('=HYPERLINK("http://evil","clic")');
    expect(escapeFormula(tx.description ?? '')).toBe(`'=HYPERLINK("http://evil","clic")`);
    expect(escapeFormula(tx.refRaw ?? '')).toBe("'@SUM(A1)");
  });

  it('filas excesivas → import failed (FILE_LIMIT), sin filas parciales y crudo borrado', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ['05/12/2026', `fila ${i}`, '', '', `${i + 1}.00`] as [string, string, string, string, string]);
    const res = await upload(owner.cookie, bankCsv(many), 'muchas.csv', bankFields());
    const id = res.body.data.importId as string;
    await expect(run(id, { maxRows: 10 })).rejects.toBeInstanceOf(UnrecoverableError);
    const imp = await getImport(id);
    expect(imp.status).toBe('failed');
    expect(imp.failedReason).toMatch(/máximo de 10 filas/);
    expect(imp.expiresAt).toBeInstanceOf(Date);
    expect(await TransactionModel.countDocuments({ importId: id })).toBe(0);
    expect(await files()).toEqual([]);
    // El hash de un import fallido no bloquea volver a subirlo.
    expect((await upload(owner.cookie, bankCsv(many), 'muchas.csv', bankFields())).status).toBe(202);
    await run((await ImportModel.findOne({ fileName: 'muchas.csv', status: 'queued' }).lean().orFail())._id.toString());
  });

  it('fila de 10 MB → import failed (FILE_LIMIT)', async () => {
    const csv = `${bankCsv(rows.slice(0, 1))}01/12/2026,${'x'.repeat(10 * 1024 * 1024)},,,1.00\n`;
    const res = await upload(owner.cookie, csv, 'fila-enorme.csv', bankFields());
    expect(res.status).toBe(202);
    await expect(run(res.body.data.importId)).rejects.toBeInstanceOf(UnrecoverableError);
    expect((await getImport(res.body.data.importId)).failedReason).toMatch(/tamaño máximo/);
  });

  it('plantilla que no encaja o columna __proto__ → failed TEMPLATE_MISMATCH sin contaminar', async () => {
    const csv = '__proto__,constructor,Monto\n1,2,3\n';
    const res = await upload(owner.cookie, csv, 'proto.csv', bankFields());
    await expect(run(res.body.data.importId)).rejects.toBeInstanceOf(UnrecoverableError);
    expect((await getImport(res.body.data.importId)).failedReason).toMatch(/plantilla no encaja/);
    expect(({} as Record<string, unknown>).Monto).toBeUndefined();
  });
});

describe('reintentos del worker', () => {
  it('error transitorio: conserva el crudo para el reintento; en el último intento falla y lo borra', async () => {
    const csv = bankCsv([['06/12/2026', 'transitorio', '', '', '3.00']]);
    const res = await upload(owner.cookie, csv, 'transitorio.csv', bankFields());
    const id = res.body.data.importId as string;
    const spy = vi.spyOn(transactionsRepo, 'insertBatch').mockRejectedValue(new Error('mongo caído'));
    await expect(run(id, { attemptsMade: 0 })).rejects.toThrow('mongo caído');
    expect((await getImport(id)).status).toBe('processing');
    expect((await files()).length).toBe(1);
    await expect(run(id, { attemptsMade: 2 })).rejects.toThrow('mongo caído');
    spy.mockRestore();
    const imp = await getImport(id);
    expect(imp.status).toBe('failed');
    expect(imp.failedReason).toBe('Error interno al procesar el archivo');
    expect(await files()).toEqual([]);
    // Ya en estado final: un job repetido no hace nada.
    expect(await run(id)).toMatchObject({ status: 'skipped' });
  });
});

describe('XLSX y vista previa', () => {
  const xlsxRows = [
    ['Fecha', 'Descripción', 'Referencia', 'Débito', 'Crédito'],
    [{ date: serialOf(2026, 12, 3) }, 'DEPOSITO NEONET', 'AUT123456', null, 250.75],
    [{ date: serialOf(2026, 12, 4) }, 'Comisión', null, 12.5, null],
  ];

  it('importa un xlsx con la plantilla de sistema', async () => {
    const buf = await buildXlsx(xlsxRows);
    const res = await upload(owner.cookie, buf, 'estado.xlsx', bankFields({ templateId: tplIds[BANK_XLSX] ?? '' }));
    expect(res.status).toBe(202);
    await run(res.body.data.importId);
    const txs = await TransactionModel.find({ importId: res.body.data.importId }).sort({ rowNo: 1 }).lean();
    expect(txs.map((t) => [t.amountCents, t.date.toISOString().slice(0, 10)])).toEqual([
      [25075, '2026-12-03'],
      [-1250, '2026-12-04'],
    ]);
    expect(txs[0]?.processor).toBe('NEONET');
  });

  it('preview detecta la plantilla por huella, muestra filas y borra el archivo', async () => {
    const res = await request(ctx.app)
      .post('/api/v1/imports/preview')
      .set('Cookie', reviewer.cookie)
      .attach('file', Buffer.from(bankCsv(rows)), { filename: 'p.csv', contentType: 'text/csv' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      fileType: 'csv',
      headers: ['Fecha', 'Descripción', 'Referencia', 'Débito', 'Crédito'],
      detectedTemplateId: tplIds[BANK_CSV],
      mappingIssues: [],
      suggestedDateFormat: 'dd/MM/yyyy',
    });
    expect(res.body.data.sampleRows).toHaveLength(rows.length);
    const x = await request(ctx.app)
      .post('/api/v1/imports/preview')
      .set('Cookie', reviewer.cookie)
      .attach('file', await buildXlsx(xlsxRows), { filename: 'p.xlsx', contentType: 'application/octet-stream' });
    expect(x.body.data.detectedTemplateId).toBe(tplIds[BANK_XLSX]);
    expect(x.body.data.sampleRows[0][0]).toBe('2026-12-03');
    expect(await files()).toEqual([]);
  });

  it('preview con plantilla explícita que no encaja reporta mappingIssues', async () => {
    const res = await request(ctx.app)
      .post(`/api/v1/imports/preview?templateId=${tplIds['Banco genérico CSV — monto con signo'] ?? ''}`)
      .set('Cookie', owner.cookie)
      .attach('file', Buffer.from(bankCsv(rows)), { filename: 'p.csv', contentType: 'text/csv' });
    expect(res.status).toBe(200);
    expect(res.body.data.detectedTemplateId).toBeNull();
    expect(res.body.data.mappingIssues).toEqual([{ path: 'columns.amount', message: expect.any(String) }]);
  });
});
