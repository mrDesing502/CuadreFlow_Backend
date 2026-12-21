import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { Types } from 'mongoose';
import { pino } from 'pino';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestApp, type TestContext } from '../helpers.js';
import { buildXlsx, serialOf, type XCell } from '../fixtures.js';
import { ImportModel } from '../../src/modules/imports/imports.model.js';
import { PeriodModel } from '../../src/modules/periods/periods.model.js';
import { TemplateModel, type TemplateDoc } from '../../src/modules/templates/templates.model.js';
import { TransactionModel } from '../../src/modules/transactions/transactions.model.js';
import { toSnapshot } from '../../src/modules/templates/templates.service.js';
import { createNormalizeProcessor } from '../../src/workers/normalize/processor.js';
import { DiskStorage } from '../../src/lib/storage/index.js';

/**
 * Prueba de carga de F1 (02 §2.3): 50k filas por streams midiendo RSS pico y duración.
 * Lenta: solo corre con `npm run test:slow` (RUN_SLOW=1). Requiere Redis de compose.
 */
const ROWS = 50_000;
const slow = !process.env.RUN_SLOW;

let ctx: TestContext;
const businessId = new Types.ObjectId();
let periodId: Types.ObjectId;

beforeAll(async () => {
  if (slow) return;
  ctx = await setupTestApp();
  const p = await PeriodModel.create({ businessId, key: '2026-12', startsAt: new Date(), endsAt: new Date() });
  periodId = p._id;
});
afterAll(async () => {
  if (!slow) await ctx.close();
});

const descriptions = ['DEPOSITO VISANET LOTE', 'TRF DISTRIB EL SOL', 'PAGO PROVEEDOR', 'VENTA CAJA', 'CHEQUE'];

async function run(fileType: 'csv' | 'xlsx', storedName: string) {
  const tpl = await TemplateModel.findOne({ scope: 'system', source: 'bank', fileType }).lean<TemplateDoc>().orFail();
  const imp = await ImportModel.create({
    businessId,
    periodId,
    source: 'bank',
    kind: 'file',
    templateId: tpl._id,
    templateSnapshot: toSnapshot(tpl),
    fileType,
    storedName,
    fileHash: Buffer.from(randomUUID()),
    status: 'queued',
  });
  const baseline = Math.round(process.memoryUsage.rss() / 1024 / 1024);
  const t0 = Date.now();
  const processor = createNormalizeProcessor({ log: pino({ level: 'silent' }), uploads: new DiskStorage(ctx.uploadDir), maxRows: 200_000 });
  await processor(
    { id: 'bench', data: { importId: imp._id.toString() }, attemptsMade: 0, opts: { attempts: 1 }, updateProgress: async () => undefined } as unknown as Job,
    undefined,
  );
  const ms = Date.now() - t0;
  const done = await ImportModel.findById(imp._id).lean().orFail();
  const count = await TransactionModel.countDocuments({ importId: imp._id });
  // Resultado visible en la salida de vitest (para anotarlo en docs/PLAN.md).
  process.stdout.write(
    `\n[50k ${fileType}] filas=${count} ms=${ms} rssBaseMb=${baseline} rssPicoMb=${done.peakRssMb} deltaMb=${(done.peakRssMb ?? 0) - baseline}\n`,
  );
  return { done, count, ms, baseline };
}

describe.skipIf(slow)('ingesta de 50k filas (lenta)', () => {
  it('CSV: 50k filas en < 30 s con RSS acotado', async () => {
    const name = randomUUID();
    const out = createWriteStream(join(ctx.uploadDir, name));
    out.write('Fecha,Descripción,Referencia,Débito,Crédito\n');
    for (let i = 0; i < ROWS; i++) {
      const day = (i % 28) + 1;
      const amount = `${((i * 7919) % 500000) / 100 + 1}`;
      const line = `${String(day).padStart(2, '0')}/12/2026,${descriptions[i % 5]} ${i},REF${100000 + i},${i % 3 === 0 ? amount : ''},${i % 3 === 0 ? '' : amount}\n`;
      if (!out.write(line)) await once(out, 'drain');
    }
    out.end();
    await once(out, 'finish');
    const r = await run('csv', name);
    expect(r.count).toBe(ROWS);
    expect(r.done.status).toBe('done');
    expect(r.ms).toBeLessThan(30_000);
    expect((r.done.peakRssMb ?? 0) - r.baseline).toBeLessThan(150);
  }, 120_000);

  it('XLSX: 50k filas en < 30 s con RSS acotado', async () => {
    const rows: XCell[][] = [['Fecha', 'Descripción', 'Referencia', 'Débito', 'Crédito']];
    for (let i = 0; i < ROWS; i++) {
      const amount = ((i * 7919) % 500000) / 100 + 1;
      rows.push([{ date: serialOf(2026, 12, (i % 28) + 1) }, `${descriptions[i % 5]} ${i}`, `REF${100000 + i}`, i % 3 === 0 ? amount : null, i % 3 === 0 ? null : amount]);
    }
    const name = randomUUID();
    await writeFile(join(ctx.uploadDir, name), await buildXlsx(rows));
    rows.length = 0;
    const r = await run('xlsx', name);
    expect(r.count).toBe(ROWS);
    expect(r.ms).toBeLessThan(30_000);
    expect((r.done.peakRssMb ?? 0) - r.baseline).toBeLessThan(150);
  }, 180_000);
});
