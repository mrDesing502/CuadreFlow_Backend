import { UnrecoverableError, type Job, type Processor } from 'bullmq';
import type { Logger } from 'pino';
import type { Types } from 'mongoose';
import { DataError } from '../../lib/files/errors.js';
import { dayToDate, periodDayRange } from '../../lib/normalize/dates.js';
import { contentHash, rowHash } from '../../lib/normalize/hash.js';
import { jobPayloadSchemas } from '../../lib/queue/queues.js';
import type { Storage } from '../../lib/storage/index.js';
import { importsRepo, type ImportStats } from '../../modules/imports/imports.repo.js';
import { MAX_ERRORS_SAMPLE, type ImportDoc } from '../../modules/imports/imports.model.js';
import { periodsRepo } from '../../modules/periods/periods.repo.js';
import { transactionsRepo, type NewTransaction } from '../../modules/transactions/transactions.repo.js';
import { normalizeRow, resolveColumns, type ResolvedColumns, type TemplateSnapshot } from './parsers/applyTemplate.js';
import { DEFAULT_LIMITS, isEmptyRow } from './parsers/types.js';
import { openRows } from './rows.js';

export const BATCH_SIZE = 1000;
/** Si más de la mitad de las filas (con al menos 20) se rechazan, la plantilla casi seguro no encaja. */
const REJECT_RATIO_MIN_ROWS = 20;
const REJECT_RATIO_MAX = 0.5;

export interface NormalizeDeps {
  log: Logger;
  uploads: Storage;
  maxRows: number;
}

export interface NormalizeResult {
  importId: string;
  status: 'done' | 'skipped';
  stats?: ImportStats;
}

class RssSampler {
  peak = process.memoryUsage.rss();
  private timer = setInterval(() => this.sample(), 500);
  constructor() {
    this.timer.unref();
  }
  sample() {
    const r = process.memoryUsage.rss();
    if (r > this.peak) this.peak = r;
  }
  stop(): number {
    clearInterval(this.timer);
    this.sample();
    return Math.round(this.peak / 1024 / 1024);
  }
}

const emptyStats = (): ImportStats => ({ rows: 0, inserted: 0, dupInFile: 0, dupCrossImport: 0, outOfPeriod: 0, rejected: 0 });

/** Núcleo del job: archivo → filas normalizadas → lotes de 1000 idempotentes. */
export async function normalizeImport(imp: ImportDoc, deps: NormalizeDeps, job?: Pick<Job, 'updateProgress'>) {
  const tpl = imp.templateSnapshot as TemplateSnapshot | undefined;
  if (!tpl || !imp.storedName) throw new DataError('TEMPLATE_MISMATCH', 'El import no tiene plantilla o archivo');
  const period = await periodsRepo.findByIdUnscoped(imp.periodId);
  if (!period) throw new DataError('TEMPLATE_MISMATCH', 'El período del import no existe');
  const range = periodDayRange(period.key);

  const stats = emptyStats();
  const errorsSample: { row: number; code: string; message: string }[] = [];
  const occurrences = new Map<string, number>();
  const currencies = new Set<string>();
  let minDay = Number.POSITIVE_INFINITY;
  let maxDay = Number.NEGATIVE_INFINITY;
  let batch: NewTransaction[] = [];
  let batches = 0;
  let physical = 0;
  let skipped = 0;
  let cols: ResolvedColumns | null = null;
  const now = new Date();

  const flush = async () => {
    if (batch.length === 0) return;
    const firsts = batch.filter((d) => !d.dup?.inFile).map((d) => d.contentHash);
    const cross = await transactionsRepo.findCrossImport(imp.businessId, imp.source, imp._id, firsts);
    for (const d of batch) {
      const other = cross.get(d.contentHash.toString('hex'));
      if (other && !d.dup?.inFile) {
        d.dup = { inFile: false, ofTxId: other };
        stats.dupCrossImport++;
      }
    }
    await transactionsRepo.insertBatch(batch);
    stats.inserted += batch.length;
    batch = [];
    batches++;
    await job?.updateProgress({ phase: 'insert', processed: stats.rows, total: null });
    if (batches % 10 === 0) await importsRepo.saveProgress(imp._id, { ...stats });
  };

  const file = await deps.uploads.localCopy(imp.storedName);
  try {
    const rows = await openRows(file.path, tpl, DEFAULT_LIMITS);
    for await (const raw of rows) {
      physical++;
      if (physical > deps.maxRows + tpl.headerRow + 1) {
        throw new DataError('FILE_LIMIT', `El archivo supera el máximo de ${deps.maxRows} filas`);
      }
      if (isEmptyRow(raw.cells)) continue;
      if (cols === null) {
        // `headerRow` = filas no vacías antes del encabezado (basura de los bancos).
        if (skipped < tpl.headerRow) {
          skipped++;
          continue;
        }
        const resolved = resolveColumns(tpl, raw.cells);
        if (resolved.issues.length > 0) {
          throw new DataError('TEMPLATE_MISMATCH', 'La plantilla no encaja con las columnas del archivo');
        }
        cols = resolved.columns;
        continue;
      }
      stats.rows++;
      const r = normalizeRow(raw.cells, cols, tpl);
      if (!r.ok) {
        stats.rejected++;
        if (errorsSample.length < MAX_ERRORS_SAMPLE) errorsSample.push({ row: raw.rowNo, ...r.error });
        continue;
      }
      const n = r.row;
      const ch = contentHash({
        source: imp.source,
        currency: n.currency,
        day: n.day,
        amountCents: n.amountCents,
        refKey: n.refKey,
        descKey: n.descKey,
      });
      const key = ch.toString('hex');
      const occ = occurrences.get(key) ?? 0;
      occurrences.set(key, occ + 1);
      if (occ > 0) stats.dupInFile++;
      const outOfPeriod = n.day < range.startDay || n.day >= range.endDay;
      if (outOfPeriod) stats.outOfPeriod++;
      currencies.add(n.currency);
      minDay = Math.min(minDay, n.day);
      maxDay = Math.max(maxDay, n.day);

      const doc: NewTransaction = {
        businessId: imp.businessId,
        periodId: imp.periodId,
        importId: imp._id,
        source: imp.source,
        rowNo: raw.rowNo,
        date: dayToDate(n.day),
        day: n.day,
        amountCents: n.amountCents,
        currency: n.currency,
        refText: n.refText,
        refNums: n.refNums,
        refSig: n.refSig,
        channel: n.channel,
        contentHash: ch,
        rowHash: rowHash(ch, occ),
        createdAt: now,
        updatedAt: now,
      };
      if (n.refRaw) doc.refRaw = n.refRaw;
      if (n.description) doc.description = n.description;
      if (n.counterparty) doc.counterparty = n.counterparty;
      if (n.processor) doc.processor = n.processor;
      if (occ > 0) doc.dup = { inFile: true };
      if (outOfPeriod) doc.outOfPeriod = true;
      batch.push(doc);
      if (batch.length >= BATCH_SIZE) await flush();
    }
  } finally {
    await file.release().catch(() => undefined);
  }
  await flush();

  if (cols === null) throw new DataError('TEMPLATE_MISMATCH', 'No se encontró el encabezado en el archivo');
  if (stats.inserted === 0) throw new DataError('NO_VALID_ROWS', 'El archivo no tiene filas válidas');
  if (stats.rows >= REJECT_RATIO_MIN_ROWS && stats.rejected / stats.rows > REJECT_RATIO_MAX) {
    throw new DataError('TOO_MANY_REJECTED', 'Más de la mitad de las filas no son válidas: revisa la plantilla');
  }
  return {
    stats,
    errorsSample,
    dateRange: { minDay, maxDay },
    currencies: [...currencies].sort(),
  };
}

/** Procesador BullMQ de la cola `normalize` (01 §2.1–2.4, 02 §3.1). */
export function createNormalizeProcessor(deps: NormalizeDeps): Processor {
  return async (job): Promise<NormalizeResult> => {
    const parsed = jobPayloadSchemas.normalize.safeParse(job.data);
    if (!parsed.success) throw new UnrecoverableError('payload inválido');
    const log = deps.log.child({ jobId: job.id, queue: 'normalize', requestId: parsed.data.requestId });
    const imp = await importsRepo.findByIdUnscoped(parsed.data.importId);
    if (!imp) throw new UnrecoverableError('el import no existe');
    if (imp.status === 'done' || imp.status === 'failed') {
      return { importId: imp._id.toString(), status: 'skipped' };
    }
    if (!(await importsRepo.markProcessing(imp._id))) return { importId: imp._id.toString(), status: 'skipped' };

    const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    const started = Date.now();
    const rss = new RssSampler();
    let removeFile = false;
    try {
      const out = await normalizeImport(imp, deps, job);
      const peakRssMb = rss.stop();
      await importsRepo.markDone(imp._id, { ...out, durationMs: Date.now() - started, peakRssMb });
      removeFile = true;
      log.info({ importId: imp._id.toString(), stats: out.stats, ms: Date.now() - started, peakRssMb }, 'import normalizado');
      return { importId: imp._id.toString(), status: 'done', stats: out.stats };
    } catch (err) {
      const peakRssMb = rss.stop();
      const isData = err instanceof DataError;
      if (isData || isLastAttempt) {
        // Fallo definitivo: se borran las filas parciales y el import queda `failed` con TTL.
        const reason = isData ? err.message : 'Error interno al procesar el archivo';
        await importsRepo.markFailed(imp._id, reason, { durationMs: Date.now() - started, peakRssMb });
        await cleanupPartial(imp._id);
        removeFile = true;
      }
      log.warn({ importId: imp._id.toString(), err: isData ? err.code : err }, 'fallo al normalizar');
      if (isData) throw new UnrecoverableError(err.message);
      throw err;
    } finally {
      rss.stop();
      // Borrado del crudo (04, requisito 8): al terminar bien o en el último intento. Si no, el
      // reintento lo necesita; el barrido de `maintenance` cubre lo que se escape (SIGKILL).
      if (removeFile && imp.storedName) await deps.uploads.delete(imp.storedName).catch(() => undefined);
    }
  };
}

async function cleanupPartial(importId: Types.ObjectId) {
  await transactionsRepo.deleteByImport(importId);
  await importsRepo.markCleaned(importId);
}
