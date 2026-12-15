import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Processor, Queue } from 'bullmq';
import type { Logger } from 'pino';
import { removeFileQuietly } from '../../lib/files/storage.js';
import { importsRepo } from '../../modules/imports/imports.repo.js';
import { transactionsRepo } from '../../modules/transactions/transactions.repo.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Margen antes de considerar que un import en curso perdió su job (lock de BullMQ = 30 s). */
const IN_FLIGHT_GRACE_MS = 15 * 60_000;

export interface MaintenanceDeps {
  log: Logger;
  uploadDir: string;
  normalizeQueue: Pick<Queue, 'getJob'>;
  orphanHours: number;
  staleHours: number;
  now?: () => number;
}

export interface MaintenanceResult {
  filesRemoved: number;
  importsFailed: number;
  importsCleaned: number;
}

/**
 * Barrido horario (01 §2.4 y §2.3 punto 4, 02 §5.1):
 * 1. imports queued/processing cuyo job ya no existe o falló (Mongo es la verdad) → `failed`;
 * 2. imports `failed` con filas parciales → se borran sus transacciones;
 * 3. archivos crudos huérfanos en UPLOAD_DIR (sin import activo y más viejos que el umbral).
 */
export async function runMaintenance(deps: MaintenanceDeps): Promise<MaintenanceResult> {
  const now = deps.now?.() ?? Date.now();
  const res: MaintenanceResult = { filesRemoved: 0, importsFailed: 0, importsCleaned: 0 };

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

export function createMaintenanceProcessor(deps: MaintenanceDeps): Processor {
  return async (job) => {
    const res = await runMaintenance(deps);
    deps.log.info({ jobId: job.id, queue: 'maintenance', ...res }, 'maintenance completado');
    return res;
  };
}
