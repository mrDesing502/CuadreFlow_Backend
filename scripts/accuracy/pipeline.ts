import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import mongoose, { Types } from 'mongoose';
import { pino } from 'pino';
import type { Job } from 'bullmq';
import type { DemoFiles } from '../demo/generate.js';
import { ImportModel } from '../../src/modules/imports/imports.model.js';
import { TemplateModel, type TemplateDoc } from '../../src/modules/templates/templates.model.js';
import { toSnapshot } from '../../src/modules/templates/templates.service.js';
import { seedSystemTemplates } from '../../src/modules/templates/templates.seeds.js';
import { TransactionModel } from '../../src/modules/transactions/transactions.model.js';
import { periodsRepo } from '../../src/modules/periods/periods.repo.js';
import { settingsRepo } from '../../src/modules/settings/settings.repo.js';
import { createReconciliationsService } from '../../src/modules/reconciliations/reconciliations.service.js';
import { reconciliationsRepo } from '../../src/modules/reconciliations/reconciliations.repo.js';
import { MatchModel } from '../../src/modules/matches/matches.model.js';
import { AlertModel } from '../../src/modules/alerts/alerts.model.js';
import { createNormalizeProcessor } from '../../src/workers/normalize/processor.js';
import { createMatchProcessor, type MatchRunStats } from '../../src/workers/match/processor.js';
import { rowKey } from '../../src/lib/normalize/rowKey.js';
import type { EvalAlert, EvalMatch } from './metrics.js';
import { DiskStorage } from '../../src/lib/storage/index.js';

/**
 * Pipeline real para `npm run accuracy` y `npm run bench`: importa `banco.csv` y `ventas.xlsx`
 * con las plantillas de sistema por el worker `normalize` (F1), crea la corrida con el servicio
 * de conciliaciones y ejecuta el procesador `match` tal como lo haría BullMQ (sin Redis: el job
 * se invoca directo). Devuelve matches y alertas traducidos a `rowKey`.
 */

const silent = pino({ level: 'silent' });
const BANK_TEMPLATE = 'Banco genérico CSV — débito/crédito';
const SALES_TEMPLATE = 'Ventas genérico XLSX';

const fakeJob = (id: string, data: Record<string, unknown>) =>
  ({ id, data, attemptsMade: 0, opts: { attempts: 1 }, updateProgress: async () => undefined }) as unknown as Job;

export async function resetDatabase(): Promise<void> {
  await mongoose.connection.db?.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
  await seedSystemTemplates();
}

async function importFile(uploadDir: string, businessId: Types.ObjectId, periodId: Types.ObjectId, templateName: string, file: Buffer) {
  const tpl = await TemplateModel.findOne({ scope: 'system', name: templateName }).lean<TemplateDoc>().orFail();
  const storedName = randomUUID();
  await writeFile(join(uploadDir, storedName), file);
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
  const processor = createNormalizeProcessor({ log: silent, uploads: new DiskStorage(uploadDir), maxRows: 400_000 });
  await processor(fakeJob(`normalize-${imp._id.toString()}`, { importId: imp._id.toString() }), undefined);
  const done = await ImportModel.findById(imp._id).lean().orFail();
  if (done.status !== 'done') throw new Error(`import ${templateName} terminó en ${done.status}: ${done.failedReason ?? ''}`);
}

export interface PipelineResult {
  matches: EvalMatch[];
  alerts: EvalAlert[];
  stats: MatchRunStats;
  importMs: number;
  matchMs: number;
  bankRows: number;
  salesRows: number;
}

export async function runPipeline(files: DemoFiles, uploadDir: string): Promise<PipelineResult> {
  const truth = files.data.truth;
  const businessId = new Types.ObjectId();
  const userId = new Types.ObjectId();
  const period = await periodsRepo.ensureByKey(businessId.toString(), truth.period);
  // Las comisiones del comercio viven en settings (03 §6.1); el demo trae las suyas.
  await settingsRepo.upsertMatching(businessId, { commissions: truth.commissions });

  const t0 = performance.now();
  await importFile(uploadDir, businessId, period._id, BANK_TEMPLATE, files.bankCsv);
  await importFile(uploadDir, businessId, period._id, SALES_TEMPLATE, files.salesXlsx);
  const importMs = performance.now() - t0;

  const service = createReconciliationsService({ matchQueue: { add: async () => ({}) as never } });
  const out = await service.create({ userId: userId.toString(), businessId: businessId.toString() }, { periodId: period._id.toString() });
  const t1 = performance.now();
  const processor = createMatchProcessor({ log: silent });
  await processor(fakeJob(out.jobId, { reconciliationId: out.reconciliationId, runId: out.runId }), undefined);
  const matchMs = performance.now() - t1;
  const run = await reconciliationsRepo.findRunUnscoped(out.runId);
  if (run?.status !== 'done') throw new Error(`la corrida terminó en ${run?.status}: ${run?.failedReason ?? ''}`);

  const keyOf = new Map<string, string>();
  let bankRows = 0;
  let salesRows = 0;
  for await (const t of TransactionModel.find({ businessId }, { source: 1, rowNo: 1 }).lean().cursor({ batchSize: 5000 })) {
    keyOf.set(String(t._id), rowKey(t.source, t.rowNo));
    if (t.source === 'bank') bankRows++;
    else salesRows++;
  }
  const k = (id: unknown) => keyOf.get(String(id)) ?? `?${String(id)}`;
  const matches: EvalMatch[] = [];
  for await (const m of MatchModel.find({ businessId, runId: run._id }, { pass: 1, status: 1, bankTxIds: 1, salesTxIds: 1 }).lean().cursor({ batchSize: 2000 })) {
    matches.push({ pass: m.pass, status: m.status as EvalMatch['status'], bank: m.bankTxIds.map(k), sales: m.salesTxIds.map(k) });
  }
  const alerts: EvalAlert[] = [];
  for await (const a of AlertModel.find({ businessId, runId: run._id }, { type: 1, txIds: 1 }).lean().cursor({ batchSize: 2000 })) {
    alerts.push({ type: a.type, keys: a.txIds.map(k) });
  }
  return { matches, alerts, stats: run.stats as MatchRunStats, importMs, matchMs, bankRows, salesRows };
}
