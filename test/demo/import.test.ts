import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Types } from 'mongoose';
import { pino } from 'pino';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestApp, type TestContext } from '../helpers.js';
import { buildDemoFiles, type DemoFiles } from '../../scripts/demo/generate.js';
import { BANK_HEADERS, SALES_HEADERS } from '../../scripts/demo/render.js';
import { ImportModel } from '../../src/modules/imports/imports.model.js';
import { PeriodModel } from '../../src/modules/periods/periods.model.js';
import { TemplateModel, type TemplateDoc } from '../../src/modules/templates/templates.model.js';
import { TransactionModel } from '../../src/modules/transactions/transactions.model.js';
import { toSnapshot } from '../../src/modules/templates/templates.service.js';
import { createNormalizeProcessor } from '../../src/workers/normalize/processor.js';
import { headerFingerprint } from '../../src/lib/normalize/text.js';
import { rowKey } from '../../src/lib/normalize/rowKey.js';
import { toBuffer } from '../../src/lib/db/mongo.js';
import { DiskStorage } from '../../src/lib/storage/index.js';

/**
 * Los archivos del demo se importan tal cual con las plantillas de sistema (F1) y cada
 * `rowKey` del ground truth apunta a una transacción (`source` + `rowNo`).
 * Con `DEMO_IMPORT_SALES=50000` sirve de prueba de carga del demo completo.
 */
let ctx: TestContext;
let demo: DemoFiles;
const businessId = new Types.ObjectId();
let periodId: Types.ObjectId;

beforeAll(async () => {
  ctx = await setupTestApp();
  const p = await PeriodModel.create({ businessId, key: '2026-11', startsAt: new Date(), endsAt: new Date() });
  periodId = p._id;
  demo = await buildDemoFiles({ seed: 7, sales: Number(process.env.DEMO_IMPORT_SALES ?? 2000), difficulty: 'default', period: '2026-11' });
});
afterAll(async () => {
  await ctx.close();
});

async function importWith(templateName: string, file: Buffer, headers: readonly string[]) {
  const tpl = await TemplateModel.findOne({ scope: 'system', name: templateName }).lean<TemplateDoc>().orFail();
  // La plantilla se autodetectaría por la huella de encabezados (02 §1.2).
  expect(toBuffer(tpl.headerFingerprint)?.equals(headerFingerprint([...headers]))).toBe(true);
  const storedName = randomUUID();
  await writeFile(join(ctx.uploadDir, storedName), file);
  const imp = await ImportModel.create({
    businessId,
    periodId,
    source: tpl.source,
    kind: 'file',
    templateId: tpl._id,
    templateSnapshot: toSnapshot(tpl),
    fileType: tpl.fileType,
    storedName,
    fileHash: Buffer.from(randomUUID()),
    status: 'queued',
  });
  const processor = createNormalizeProcessor({ log: pino({ level: 'silent' }), uploads: new DiskStorage(ctx.uploadDir), maxRows: 200_000 });
  await processor(
    { id: 'demo', data: { importId: imp._id.toString() }, attemptsMade: 0, opts: { attempts: 1 }, updateProgress: async () => undefined } as unknown as Job,
    undefined,
  );
  const done = await ImportModel.findById(imp._id).lean().orFail();
  const txs = await TransactionModel.find({ importId: imp._id }).lean();
  return { done, txs };
}

describe('demo → normalizador F1', () => {
  it('banco.csv y ventas.xlsx se importan completos y el ground truth cruza por rowKey', async () => {
    const bank = await importWith('Banco genérico CSV — débito/crédito', demo.bankCsv, BANK_HEADERS);
    const sales = await importWith('Ventas genérico XLSX', demo.salesXlsx, SALES_HEADERS);
    const t = demo.data.truth;

    for (const [side, r, rows] of [
      ['bank', bank, demo.data.bank],
      ['sales', sales, demo.data.sales],
    ] as const) {
      expect(r.done.status, side).toBe('done');
      expect(r.done.stats?.rejected, side).toBe(0);
      expect(r.txs, side).toHaveLength(rows.length);
      const dups = t.errors.filter((e) => e.type === 'duplicado' && e[side].length > 0).length;
      expect(r.done.stats?.dupInFile, side).toBe(dups);
    }

    const byKey = new Map([...bank.txs, ...sales.txs].map((tx) => [rowKey(tx.source, tx.rowNo), tx]));
    const amount = (k: string) => {
      const tx = byKey.get(k);
      expect(tx, k).toBeDefined();
      return tx?.amountCents ?? 0;
    };
    // Cada fila generada llega con su fecha y monto exactos.
    for (const r of demo.data.bank) expect(byKey.get(rowKey('bank', r.rowNo))).toMatchObject({ day: r.day, amountCents: r.amountCents });
    for (const r of demo.data.sales) expect(byKey.get(rowKey('sales', r.rowNo))).toMatchObject({ day: r.day, amountCents: r.amountCents, currency: 'GTQ' });

    // Las sumas de los grupos cuadran con lo que guardó el normalizador.
    for (const g of t.groups) {
      const b = g.bank.reduce((s, k) => s + amount(k), 0);
      const v = g.sales.reduce((s, k) => s + amount(k), 0);
      expect(b, g.id).toBe(v - (g.feeCents ?? 0));
      if (g.channel === 'card') {
        for (const k of [...g.bank, ...g.sales]) expect(byKey.get(k)?.processor, k).toBe(g.processor);
      }
    }
    // Los duplicados sembrados quedan marcados (no se descartan).
    for (const e of t.errors.filter((x) => x.type === 'duplicado')) {
      const copy = byKey.get(e.bank[0] ?? e.sales[0] ?? '');
      expect(copy?.dup?.inFile).toBe(true);
    }
    // Ninguna otra fila se marca como duplicada por accidente.
    const flagged = [...byKey.values()].filter((tx) => tx.dup?.inFile).length;
    expect(flagged).toBe(t.stats.errorsByType.duplicado);
  }, 60_000);
});
