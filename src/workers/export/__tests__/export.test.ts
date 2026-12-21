/* eslint-disable @typescript-eslint/no-non-null-assertion */
import { mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Types, type Model } from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { Worker, UnrecoverableError, type Job } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { AlertModel as AlertM } from '../../../modules/alerts/alerts.model.js';
import { ExportModel } from '../../../modules/exports/exports.model.js';
import { MatchModel as MatchM } from '../../../modules/matches/matches.model.js';
import { PeriodModel } from '../../../modules/periods/periods.model.js';
import { ReconciliationModel, RunModel } from '../../../modules/reconciliations/reconciliations.model.js';
import { TransactionModel as TxM } from '../../../modules/transactions/transactions.model.js';
import { readXlsxRows } from '../../normalize/parsers/xlsx.js';
import { runMaintenance } from '../../maintenance/processor.js';
import { createExportProcessor } from '../processor.js';
import { DiskStorage } from '../../../lib/storage/index.js';

type Loose = Model<{ _id: Types.ObjectId; [k: string]: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
const AlertModel = AlertM as unknown as Loose;
const MatchModel = MatchM as unknown as Loose;
const TransactionModel = TxM as unknown as Loose;

let ctx: TestContext;
let exportDir: string;
let owner: { cookie: string; businessId: string; userId: string };
const log = pino({ level: 'silent' });
const oid = () => new Types.ObjectId();
const HOUR = 3_600_000;
const EVIL = '=HYPERLINK("http://evil.test","x")';
let seq = 0;
let processor: ReturnType<typeof createExportProcessor>;

beforeAll(async () => {
  exportDir = await mkdtemp(join(tmpdir(), 'cf-export-worker-'));
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50', EXPORT_DIR: exportDir });
  owner = await createAndLogin(ctx.app, { email: 'dueno@e.test', role: 'owner' });
  processor = createExportProcessor({ log, exports: new DiskStorage(exportDir), ttlHours: 1 });
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await Promise.all(
    [PeriodModel, ReconciliationModel, RunModel, ExportModel, MatchModel, AlertModel, TransactionModel].map((m) => (m as unknown as { deleteMany(f: object): Promise<unknown> }).deleteMany({})),
  );
  await ctx.queues.export.obliterate({ force: true });
});

/** Conciliación con corrida `done`, 2 transacciones, 2 matches (uno con diferencia) y 2 alertas abiertas. */
async function seed() {
  const businessId = new Types.ObjectId(owner.businessId);
  const period = await PeriodModel.create({ businessId, key: seq++ === 0 ? '2026-11' : `${2100 + seq}-11`, startsAt: new Date('2026-11-01T06:00:00Z'), endsAt: new Date('2026-12-01T06:00:00Z') });
  const rec = await ReconciliationModel.create({ businessId, periodId: period._id });
  const run = await RunModel.create({
    businessId, reconciliationId: rec._id, periodId: period._id, runNo: 1, status: 'done', jobId: `match-${rec._id}-x`,
    importIds: [oid()], settingsSnapshot: {}, finishedAt: new Date(),
  });
  await ReconciliationModel.updateOne({ _id: rec._id }, { $set: { activeRunId: run._id } });
  const tx = (source: 'bank' | 'sales', rowNo: number, refRaw: string, amountCents: number) => ({
    businessId, periodId: period._id, importId: oid(), source, rowNo, date: new Date(0), day: 20_400, amountCents, currency: 'GTQ',
    refRaw, contentHash: Buffer.alloc(16, rowNo), rowHash: Buffer.alloc(16, rowNo + (source === 'bank' ? 0 : 100)),
  });
  const [b1, s1, b2, s2, b3] = await TransactionModel.insertMany([
    tx('bank', 2, 'DEP-1', 150_050), tx('sales', 2, 'V-1', 150_050), tx('bank', 3, 'DEP-2', 20_000), tx('sales', 3, 'V-2', 20_100), tx('bank', 4, EVIL, 9_999),
  ]);
  const mk = (status: string, pass: string, b: Types.ObjectId, s: Types.ObjectId, ba: number, sa: number, k: number) => ({
    businessId, reconciliationId: rec._id, runId: run._id, periodId: period._id, pairKey: Buffer.alloc(16, k), kind: '1:1', pass, status, score: 90,
    breakdown: {}, bankTxIds: [b], salesTxIds: [s], bankAmountCents: ba, salesAmountCents: sa, expectedCents: sa, diffCents: ba - sa, currency: 'GTQ',
    dayMin: 20_400, dayDiff: 0, refBank: EVIL, refSales: 'V', active: true,
  });
  await MatchModel.create([mk('auto', 'P1', b1!._id, s1!._id, 150_050, 150_050, 1), mk('suggested', 'P3a', b2!._id, s2!._id, 20_000, 20_100, 2)]);
  const al = (type: 'pago_no_reportado' | 'venta_sin_cobro', severityRank: number, severity: 'high' | 'medium', amountCents: number, k: number, txIds: Types.ObjectId[]) => ({
    businessId, reconciliationId: rec._id, runId: run._id, periodId: period._id, alertKey: Buffer.alloc(16, k), type, severity, severityRank,
    amountCents, currency: 'GTQ', txIds, day: 20_400, reason: { code: type, message: 'motivo' }, status: 'open' as const,
  });
  await AlertModel.create([al('pago_no_reportado', 3, 'high', 9_999, 1, [b3!._id]), al('venta_sin_cobro', 2, 'medium', 5_000, 2, [s2!._id])]);
  return { rec, period, run, businessId };
}

async function newExport(format: 'xlsx' | 'pdf', over: Record<string, unknown> = {}) {
  const s = await seed();
  const doc = await ExportModel.create({
    businessId: s.businessId, reconciliationId: s.rec._id, runId: s.run._id, periodId: s.period._id, format, status: 'queued',
    createdBy: new Types.ObjectId(owner.userId), ...over,
  });
  return { ...s, doc };
}

const fakeJob = (exportId: string, over: { attemptsMade?: number; attempts?: number } = {}) =>
  ({ id: `export-${exportId}`, data: { exportId }, attemptsMade: over.attemptsMade ?? 0, opts: { attempts: over.attempts ?? 3 }, updateProgress: async () => undefined }) as unknown as Job;

async function sheet(path: string, name: string) {
  const rows: Array<Array<string | number | unknown>> = [];
  for await (const r of readXlsxRows(path, { sheet: name })) rows.push(r.cells);
  return rows;
}

describe('worker export', () => {
  it('xlsx: tres hojas, monto como número y fórmula escapada', async () => {
    const { doc } = await newExport('xlsx');
    const res = await processor(fakeJob(doc._id.toString()), 'tok');
    expect(res).toMatchObject({ status: 'done' });
    const e = await ExportModel.findById(doc._id).lean();
    expect(e?.status).toBe('done');
    expect(e?.sizeBytes).toBeGreaterThan(100);
    expect(e!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 0.9 * HOUR);
    const file = join(exportDir, `${doc._id}.xlsx`);
    expect((await stat(file)).size).toBe(e?.sizeBytes);
    expect((await readdir(exportDir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    const resumen = await sheet(file, 'Resumen');
    expect(resumen[0]).toEqual(['Concepto', 'Valor', 'Cantidad', 'Monto']);
    expect(resumen.some((r) => r[0] === 'Período' && r[1] === '2026-11')).toBe(true);
    expect(resumen.some((r) => r[0] === 'Conciliado: banco' && r[3] === 1500.5)).toBe(true);
    const matches = await sheet(file, 'Matches');
    expect(matches).toHaveLength(3);
    const auto = matches.find((r) => r[0] === 'auto')!;
    expect(auto[4]).toBe('bank:r2');
    expect(auto[5]).toBe('sales:r2');
    expect(auto[9]).toBe(1500.5);
    expect(String(auto[7])).toBe(`'${EVIL}`);
    expect(String(auto[7])).not.toBe(EVIL);
    const pend = await sheet(file, 'Pendientes');
    expect(pend).toHaveLength(3);
    expect(pend[1]![0]).toBe('pago_no_reportado');
    expect(String(pend[1]![5]).startsWith('=')).toBe(false);
  });

  it('pdf: archivo válido', async () => {
    const { doc } = await newExport('pdf');
    await processor(fakeJob(doc._id.toString()), 'tok');
    const buf = await readFile(join(exportDir, `${doc._id}.pdf`));
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(buf.subarray(-20).toString()).toContain('%%EOF');
    expect((await ExportModel.findById(doc._id).lean())?.status).toBe('done');
  });

  it('idempotente: segunda corrida no cambia el estado ni deja .tmp', async () => {
    const { doc } = await newExport('pdf');
    await processor(fakeJob(doc._id.toString()), 'tok');
    const first = await ExportModel.findById(doc._id).lean();
    const res = await processor(fakeJob(doc._id.toString()), 'tok');
    expect(res).toMatchObject({ status: 'skipped' });
    const second = await ExportModel.findById(doc._id).lean();
    expect(second).toMatchObject({ status: 'done', sizeBytes: first?.sizeBytes });
    expect(second?.expiresAt).toEqual(first?.expiresAt);
    expect((await readdir(exportDir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('payload inválido o export inexistente → UnrecoverableError', async () => {
    await expect(processor({ data: { x: 1 } } as unknown as Job, 'tok')).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(processor(fakeJob(oid().toString()), 'tok')).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('corrida inexistente → failed (Unrecoverable) sin .tmp; error transitorio solo falla en el último intento', async () => {
    const { doc } = await newExport('xlsx', { runId: oid() });
    await expect(processor(fakeJob(doc._id.toString()), 'tok')).rejects.toBeInstanceOf(UnrecoverableError);
    const e = await ExportModel.findById(doc._id).lean();
    expect(e?.status).toBe('failed');
    expect(e?.failedReason).toBe('La corrida de la exportación ya no existe');
    expect((await readdir(exportDir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    // Transitorio: EXPORT_DIR inexistente → rename/escritura fallan.
    const bad = createExportProcessor({ log, exports: new DiskStorage(join(exportDir, 'no-existe')), ttlHours: 1 });
    const t = await newExport('pdf');
    await expect(bad(fakeJob(t.doc._id.toString(), { attemptsMade: 0 }), 'tok')).rejects.toThrow();
    expect((await ExportModel.findById(t.doc._id).lean())?.status).toBe('processing');
    await expect(bad(fakeJob(t.doc._id.toString(), { attemptsMade: 2 }), 'tok')).rejects.toThrow();
    const f = await ExportModel.findById(t.doc._id).lean();
    expect(f?.status).toBe('failed');
    expect(f?.failedReason).toBe('No se pudo generar la exportación; intenta de nuevo');
  });

  it('punta a punta: POST export → worker → GET download', async () => {
    const { rec } = await seed();
    const worker = new Worker('export', createExportProcessor({ log, exports: new DiskStorage(exportDir), ttlHours: 1 }), { connection: ctx.bull });
    try {
      const res = await request(ctx.app).post(`/api/v1/reconciliations/${rec._id}/exports`).set('Cookie', owner.cookie).set('Origin', TEST_ORIGIN).send({ format: 'xlsx' });
      expect(res.status).toBe(202);
      const id = res.body.data.exportId as string;
      for (let i = 0; i < 100; i++) {
        const e = await ExportModel.findById(id).lean();
        if (e?.status === 'done' || e?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const dl = await request(ctx.app).get(`/api/v1/exports/${id}/download`).set('Cookie', owner.cookie).set('Origin', TEST_ORIGIN).buffer(true).parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect(dl.status).toBe(200);
      expect((dl.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    } finally {
      await worker.close();
    }
  });
});

describe('maintenance de exports', () => {
  const sweep = () =>
    runMaintenance({ log, uploads: new DiskStorage(ctx.uploadDir), normalizeQueue: ctx.queues.normalize, orphanHours: 2, staleHours: 24, exports: new DiskStorage(exportDir), exportTtlHours: 1, exportQueue: ctx.queues.export });

  it('caduca done vencidos, borra sus archivos y huérfanos viejos; respeta vigentes y nombres ajenos', async () => {
    const old = await newExport('xlsx', { status: 'done', sizeBytes: 3, expiresAt: new Date(Date.now() - 1000) });
    const live = await newExport('pdf', { status: 'done', sizeBytes: 3, expiresAt: new Date(Date.now() + HOUR) });
    const orphan = oid().toString();
    const orphanNew = oid().toString();
    await writeFile(join(exportDir, `${old.doc._id}.xlsx`), 'x');
    await writeFile(join(exportDir, `${live.doc._id}.pdf`), 'x');
    await writeFile(join(exportDir, `${orphan}.tmp`), 'x');
    await writeFile(join(exportDir, `${orphanNew}.pdf`), 'x');
    await writeFile(join(exportDir, 'ajeno.txt'), 'x');
    const t = new Date(Date.now() - 3 * HOUR);
    await utimes(join(exportDir, `${orphan}.tmp`), t, t);

    const res = await sweep();
    expect(res.exportsExpired).toBe(1);
    expect((await ExportModel.findById(old.doc._id).lean())?.status).toBe('expired');
    expect((await ExportModel.findById(live.doc._id).lean())?.status).toBe('done');
    const names = (await readdir(exportDir)).filter((n) => n !== '.gitkeep');
    expect(names).toContain(`${live.doc._id}.pdf`);
    expect(names).toContain(`${orphanNew}.pdf`);
    expect(names).toContain('ajeno.txt');
    expect(names).not.toContain(`${old.doc._id}.xlsx`);
    expect(names).not.toContain(`${orphan}.tmp`);
  });

  it('marca failed los queued/processing atascados sin job', async () => {
    const stuck = await newExport('xlsx', { status: 'processing' });
    await ExportModel.collection.updateOne({ _id: stuck.doc._id }, { $set: { updatedAt: new Date(Date.now() - 48 * HOUR) } });
    const res = await sweep();
    expect(res.exportsFailed).toBe(1);
    expect((await ExportModel.findById(stuck.doc._id).lean())?.status).toBe('failed');
  });
});
