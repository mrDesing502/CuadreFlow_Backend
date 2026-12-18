import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Processor, Queue } from 'bullmq';
import type { Logger } from 'pino';
import { removeFileQuietly } from '../../lib/files/storage.js';
import { closePeriod } from '../../modules/periods/periods.close.js';
import { purgeRetention } from '../../modules/periods/periods.purge.js';
import { periodsRepo } from '../../modules/periods/periods.repo.js';
import { jobIds } from '../../lib/queue/queues.js';
import { exportsRepo } from '../../modules/exports/exports.repo.js';
import { importsRepo } from '../../modules/imports/imports.repo.js';
import { transactionsRepo } from '../../modules/transactions/transactions.repo.js';

const EXPORT_FILE = /^([a-f0-9]{24})\.(tmp|xlsx|pdf)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Margen antes de considerar que un import en curso perdió su job (lock de BullMQ = 30 s). */
const CLOSING_STUCK_MS = 15 * 60_000;
const IN_FLIGHT_GRACE_MS = 15 * 60_000;

export interface MaintenanceDeps {
  log: Logger;
  uploadDir: string;
  normalizeQueue: Pick<Queue, 'getJob'>;
  /** Para reencolar cierres atascados; sin ella el barrido no los reanuda. */
  maintenanceQueue?: Pick<Queue, 'getJob' | 'add'>;
  orphanHours: number;
  staleHours: number;
  /** F5: barrido de exportaciones; sin `exportDir` no se hace. */
  exportDir?: string;
  exportTtlHours?: number;
  exportQueue?: Pick<Queue, 'getJob'>;
  now?: () => number;
}

export interface MaintenanceResult {
  filesRemoved: number;
  importsFailed: number;
  importsCleaned: number;
  closesRequeued: number;
  exportsExpired: number;
  exportsFailed: number;
  exportFilesRemoved: number;
}

/**
 * Barrido horario (01 §2.4 y §2.3 punto 4, 02 §5.1):
 * 1. imports queued/processing cuyo job ya no existe o falló (Mongo es la verdad) → `failed`;
 * 2. imports `failed` con filas parciales → se borran sus transacciones;
 * 3. períodos en `closing` sin job vivo desde hace > 15 min → se reencola el cierre;
 * 4. archivos crudos huérfanos en UPLOAD_DIR (sin import activo y más viejos que el umbral);
 * 5. exports caducados (`done` con `expiresAt` pasado → `expired` y se borra el archivo), `queued/processing`
 *    atascados sin job → `failed`, y archivos huérfanos de EXPORT_DIR.
 */
export async function runMaintenance(deps: MaintenanceDeps): Promise<MaintenanceResult> {
  const now = deps.now?.() ?? Date.now();
  const res: MaintenanceResult = { filesRemoved: 0, importsFailed: 0, importsCleaned: 0, closesRequeued: 0, exportsExpired: 0, exportsFailed: 0, exportFilesRemoved: 0 };

  for (const imp of await importsRepo.findInFlightBefore(new Date(now - IN_FLIGHT_GRACE_MS))) {
    const job = imp.jobId ? await deps.normalizeQueue.getJob(imp.jobId) : undefined;
    const state = job ? await job.getState() : 'missing';
    const stale = (imp.updatedAt?.getTime() ?? 0) < now - deps.staleHours * 3_600_000;
    if (['missing', 'unknown', 'failed', 'completed'].includes(state) || stale) {
      await importsRepo.markFailed(imp._id, 'El procesamiento se interrumpió; vuelve a subir el archivo');
      if (stale && job && state !== 'active') await job.remove().catch(() => undefined);
      await removeFileQuietly(imp.storedName ? join(deps.uploadDir, imp.storedName) : undefined);
      res.importsFailed++;
    }
  }

  for (const imp of await importsRepo.findFailedNotCleaned()) {
    await transactionsRepo.deleteByImport(imp._id);
    await importsRepo.markCleaned(imp._id);
    res.importsCleaned++;
  }

  // Cierres de período atascados: `closing` sin actividad y sin job vivo → se reencola (02 §4.3).
  if (deps.maintenanceQueue) {
    for (const p of await periodsRepo.findClosingBefore(new Date(now - CLOSING_STUCK_MS))) {
      const jobId = jobIds.closePeriod(p._id.toString(), p.version);
      const job = await deps.maintenanceQueue.getJob(jobId).catch(() => undefined);
      const state = job ? await job.getState().catch(() => 'unknown') : 'missing';
      if (['waiting', 'active', 'delayed', 'waiting-children', 'prioritized'].includes(state)) continue;
      if (job) await job.remove().catch(() => undefined);
      await deps.maintenanceQueue.add('close', { task: 'closePeriod', periodId: p._id.toString() }, { jobId });
      res.closesRequeued++;
    }
  }

  if (deps.exportDir) await sweepExports(deps, deps.exportDir, now, res);

  let names: string[] = [];
  try {
    names = await readdir(deps.uploadDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const cutoff = now - deps.orphanHours * 3_600_000;
  for (const name of names) {
    if (!UUID.test(name)) continue; // solo se tocan archivos creados por el storage (UUID)
    const path = join(deps.uploadDir, name);
    const st = await stat(path).catch(() => null);
    if (!st?.isFile() || st.mtimeMs > cutoff) continue;
    if (await importsRepo.isFileInUse(name)) continue;
    await removeFileQuietly(path);
    res.filesRemoved++;
  }
  return res;
}

async function sweepExports(deps: MaintenanceDeps, dir: string, now: number, res: MaintenanceResult): Promise<void> {
  const rm = async (id: string, exts: string[]) => {
    for (const ext of exts) {
      const path = join(dir, `${id}.${ext}`);
      if ((await stat(path).catch(() => null))?.isFile()) {
        await removeFileQuietly(path);
        res.exportFilesRemoved++;
      }
    }
  };
  for (const e of await exportsRepo.findDoneExpired(new Date(now))) {
    await rm(e._id.toString(), ['tmp', 'xlsx', 'pdf']);
    await exportsRepo.markExpired(e._id);
    res.exportsExpired++;
  }
  for (const e of await exportsRepo.findInFlightBefore(new Date(now - deps.staleHours * 3_600_000))) {
    const job = deps.exportQueue ? await deps.exportQueue.getJob(`export-${e._id.toString()}`).catch(() => undefined) : undefined;
    const state = job ? await job.getState().catch(() => 'unknown') : 'missing';
    if (!['missing', 'unknown', 'failed', 'completed'].includes(state)) continue;
    await exportsRepo.markFailedFinal(e._id, 'La exportación se interrumpió; vuelve a solicitarla');
    await rm(e._id.toString(), ['tmp']);
    res.exportsFailed++;
  }
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const cutoff = now - (deps.exportTtlHours ?? 1) * 3_600_000;
  for (const name of names) {
    const m = EXPORT_FILE.exec(name);
    if (!m) continue; // solo nombres que crea el worker
    const path = join(dir, name);
    const st = await stat(path).catch(() => null);
    if (!st?.isFile()) continue;
    const exp = await exportsRepo.findByIdUnscoped(m[1] as string);
    if (exp?.status === 'queued' || exp?.status === 'processing') continue;
    if (exp?.status === 'done' && exp.expiresAt && exp.expiresAt.getTime() > now) continue;
    // Sin documento: huérfano solo si es más viejo que el TTL.
    if (!exp && st.mtimeMs > cutoff) continue;
    await removeFileQuietly(path);
    res.exportFilesRemoved++;
  }
}

export function createMaintenanceProcessor(deps: MaintenanceDeps): Processor {
  return async (job) => {
    const data = job.data as { task?: string; periodId?: string };
    if (data.task === 'closePeriod' && data.periodId) {
      const out = await closePeriod(data.periodId, deps.log);
      deps.log.info({ jobId: job.id, queue: 'maintenance', ...out }, 'cierre de período completado');
      return out;
    }
    if (data.task === 'purgeRetention') {
      const out = await purgeRetention(deps.log, new Date(deps.now?.() ?? Date.now()));
      deps.log.info({ jobId: job.id, queue: 'maintenance', ...out }, 'purga por retención completada');
      return out;
    }
    const res = await runMaintenance(deps);
    deps.log.info({ jobId: job.id, queue: 'maintenance', ...res }, 'maintenance completado');
    return res;
  };
}
