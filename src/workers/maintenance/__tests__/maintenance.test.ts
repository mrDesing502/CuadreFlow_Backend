import { randomUUID } from 'node:crypto';
import { readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Types } from 'mongoose';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { ImportModel } from '../../../modules/imports/imports.model.js';
import { TransactionModel } from '../../../modules/transactions/transactions.model.js';
import { runMaintenance } from '../processor.js';
import { DiskStorage } from '../../../lib/storage/index.js';

let ctx: TestContext;
const HOUR = 3_600_000;
const businessId = new Types.ObjectId();
const periodId = new Types.ObjectId();

beforeAll(async () => {
  ctx = await setupTestApp();
});
afterAll(async () => {
  await ctx.close();
});

const oldFile = async (name: string, hoursAgo: number) => {
  const p = join(ctx.uploadDir, name);
  await writeFile(p, 'x');
  const t = new Date(Date.now() - hoursAgo * HOUR);
  await utimes(p, t, t);
};

const newImport = (data: Record<string, unknown>) =>
  ImportModel.create({ businessId, periodId, source: 'bank', kind: 'file', fileHash: Buffer.from(randomUUID()), ...data });

const tx = (importId: Types.ObjectId, i: number) => ({
  businessId,
  periodId,
  importId,
  source: 'bank',
  rowNo: i,
  date: new Date(0),
  day: 0,
  amountCents: 100,
  currency: 'GTQ',
  contentHash: Buffer.alloc(16, i),
  rowHash: Buffer.alloc(16, i),
});

describe('maintenance', () => {
  it('barre crudos huérfanos viejos, respeta los de imports activos y archivos ajenos', async () => {
    const orphan = randomUUID();
    const active = randomUUID();
    const recent = randomUUID();
    await oldFile(orphan, 5);
    await oldFile(active, 5);
    await oldFile(recent, 0);
    await oldFile('no-es-uuid.txt', 5);
    const job = await ctx.queues.normalize.add('normalize', { importId: new Types.ObjectId().toString() }, { jobId: `normalize-${randomUUID()}` });
    await newImport({ storedName: active, status: 'queued', jobId: job.id });

    const res = await runMaintenance({
      log: pino({ level: 'silent' }),
      uploads: new DiskStorage(ctx.uploadDir),
      normalizeQueue: ctx.queues.normalize,
      orphanHours: 2,
      staleHours: 24,
    });
    expect(res.filesRemoved).toBe(1);
    expect((await readdir(ctx.uploadDir)).sort()).toEqual([active, recent, 'no-es-uuid.txt'].sort());
  });

  it('marca failed los imports sin job vivo y limpia filas parciales de los fallidos', async () => {
    const lost = await newImport({ status: 'processing', jobId: `normalize-${new Types.ObjectId().toString()}`, storedName: randomUUID() });
    await ImportModel.collection.updateOne({ _id: lost._id }, { $set: { updatedAt: new Date(Date.now() - HOUR) } });
    await TransactionModel.insertMany([tx(lost._id, 1), tx(lost._id, 2)]);
    const fresh = await newImport({ status: 'processing', jobId: 'normalize-x' });

    const res = await runMaintenance({
      log: pino({ level: 'silent' }),
      uploads: new DiskStorage(ctx.uploadDir),
      normalizeQueue: ctx.queues.normalize,
      orphanHours: 2,
      staleHours: 24,
    });
    expect(res.importsFailed).toBe(1);
    expect(res.importsCleaned).toBeGreaterThanOrEqual(1);
    const after = await ImportModel.findById(lost._id).lean().orFail();
    expect(after).toMatchObject({ status: 'failed' });
    expect(after.expiresAt).toBeInstanceOf(Date);
    expect(after.cleanedAt).toBeInstanceOf(Date);
    expect(await TransactionModel.countDocuments({ importId: lost._id })).toBe(0);
    expect((await ImportModel.findById(fresh._id).lean().orFail()).status).toBe('processing'); // dentro del margen
  });
});
