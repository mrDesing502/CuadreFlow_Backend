import { Errors } from '../../lib/http/errors.js';
import { importsRepo } from '../imports/imports.repo.js';
import type { ImportStatus } from '../imports/imports.model.js';
import type { RunStatus } from '../reconciliations/reconciliations.model.js';
import { periodsRepo } from '../periods/periods.repo.js';
import { exportsRepo } from '../exports/exports.repo.js';
import type { ExportStatus } from '../exports/exports.model.js';
import { reconciliationsRepo } from '../reconciliations/reconciliations.repo.js';
import type { JobQueue } from '../../lib/queue/queues.js';

export interface JobsDeps {
  normalizeQueue?: Pick<JobQueue, 'getJob'>;
  matchQueue?: Pick<JobQueue, 'getJob'>;
  maintenanceQueue?: Pick<JobQueue, 'getJob'>;
  exportQueue?: Pick<JobQueue, 'getJob'>;
}

type JobState = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed';

const fromImportStatus: Record<ImportStatus, JobState> = {
  queued: 'waiting',
  processing: 'active',
  done: 'completed',
  failed: 'failed',
};

const fromRunStatus: Record<RunStatus, JobState> = {
  queued: 'waiting',
  running: 'active',
  done: 'completed',
  superseded: 'completed',
  failed: 'failed',
};

const fromExportStatus: Record<ExportStatus, JobState> = {
  queued: 'waiting',
  processing: 'active',
  done: 'completed',
  expired: 'completed',
  failed: 'failed',
};

const normalizeState = (s: string): JobState => {
  if (s === 'active' || s === 'completed' || s === 'failed' || s === 'delayed') return s;
  return 'waiting'; // waiting, waiting-children, prioritized, unknown
};

/**
 * GET /jobs/:id (01 §3.4). La pertenencia se comprueba en Mongo (el recurso del job debe ser del
 * negocio del usuario; si no, 404). Si Redis ya no tiene el job, el estado sale de Mongo.
 */
export function createJobsService(deps: JobsDeps) {
  /** `match-<reconciliationId>-<runId>`: la corrida debe ser del negocio y de esa conciliación. */
  async function getMatchJob(businessId: string, id: string, reconciliationId: string, runId: string) {
    const run = await reconciliationsRepo.findRun(businessId, runId);
    if (!run || run.reconciliationId.toString() !== reconciliationId || run.jobId !== id) throw Errors.notFound('Job no encontrado');
    const job = deps.matchQueue ? await deps.matchQueue.getJob(id).catch(() => undefined) : undefined;
    // Mongo es la verdad del final (done/failed); Redis da el progreso mientras corre.
    const final = run.status === 'done' || run.status === 'failed' || run.status === 'superseded';
    const state: JobState = job && !final ? normalizeState(await job.getState()) : fromRunStatus[run.status];
    const progress =
      job && typeof job.progress === 'object' && job.progress !== null
        ? (job.progress as Record<string, unknown>)
        : { phase: run.status, processed: null, total: null };
    return {
      id,
      queue: 'match',
      state,
      progress,
      resourceId: reconciliationId,
      runId,
      failedReason: state === 'failed' ? (run.failedReason ?? 'Error al conciliar') : null,
      attemptsMade: job?.attemptsMade ?? 0,
      finishedAt: run.finishedAt ?? (job?.finishedOn ? new Date(job.finishedOn) : null),
    };
  }

  /** `close-<periodId>-v<n>`: el período debe ser del negocio; sin job en Redis, el estado sale del período. */
  async function getCloseJob(businessId: string, id: string, periodId: string) {
    const period = await periodsRepo.findById(businessId, periodId);
    if (!period || period.status === 'open') throw Errors.notFound('Job no encontrado');
    const job = deps.maintenanceQueue ? await deps.maintenanceQueue.getJob(id).catch(() => undefined) : undefined;
    const final = period.status === 'closed';
    const state: JobState = job && !final ? normalizeState(await job.getState()) : final ? 'completed' : 'active';
    return {
      id,
      queue: 'maintenance',
      state,
      progress: { phase: period.status, processed: period.carryover?.count ?? null, total: null },
      resourceId: periodId,
      failedReason: state === 'failed' ? 'Error al cerrar el período' : null,
      attemptsMade: job?.attemptsMade ?? 0,
      finishedAt: period.closedAt ?? (job?.finishedOn ? new Date(job.finishedOn) : null),
    };
  }

  /** `export-<exportId>`: el export debe ser del negocio; Mongo manda en el estado final. */
  async function getExportJob(businessId: string, id: string, exportId: string) {
    const exp = await exportsRepo.findById(businessId, exportId);
    if (!exp || id !== `export-${exportId}`) throw Errors.notFound('Job no encontrado');
    const job = deps.exportQueue ? await deps.exportQueue.getJob(id).catch(() => undefined) : undefined;
    const final = exp.status === 'done' || exp.status === 'failed' || exp.status === 'expired';
    const state: JobState = job && !final ? normalizeState(await job.getState()) : fromExportStatus[exp.status];
    const progress =
      job && typeof job.progress === 'object' && job.progress !== null
        ? (job.progress as Record<string, unknown>)
        : { phase: exp.status, processed: null, total: null };
    return {
      id,
      queue: 'export',
      state,
      progress,
      resourceId: exportId,
      failedReason: state === 'failed' ? (exp.failedReason ?? 'Error al exportar') : null,
      attemptsMade: job?.attemptsMade ?? 0,
      finishedAt: final ? ((exp as { updatedAt?: Date }).updatedAt ?? null) : job?.finishedOn ? new Date(job.finishedOn) : null,
    };
  }

  return {
    async get(businessId: string, id: string) {
      const [queue, resourceId, runId] = id.split('-') as [string, string, string | undefined];
      if (queue === 'close') return getCloseJob(businessId, id, resourceId);
      if (queue === 'export') return getExportJob(businessId, id, resourceId);
      if (queue === 'match') return getMatchJob(businessId, id, resourceId, runId ?? '');
      if (queue !== 'normalize') throw Errors.notFound('Job no encontrado');
      const imp = await importsRepo.findById(businessId, resourceId);
      if (!imp || imp.jobId !== id) throw Errors.notFound('Job no encontrado');

      const job = deps.normalizeQueue ? await deps.normalizeQueue.getJob(id).catch(() => undefined) : undefined;
      const state: JobState = job ? normalizeState(await job.getState()) : fromImportStatus[imp.status];
      const progress =
        job && typeof job.progress === 'object' && job.progress !== null
          ? (job.progress as Record<string, unknown>)
          : { phase: imp.status === 'done' ? 'done' : imp.status, processed: imp.stats?.rows ?? 0, total: null };
      const finishedOn = job?.finishedOn ? new Date(job.finishedOn) : (imp.finishedAt ?? null);
      return {
        id,
        queue,
        state,
        progress,
        resourceId,
        // Motivo propio y genérico guardado en Mongo; nunca el error crudo del worker.
        failedReason: state === 'failed' ? (imp.failedReason ?? 'Error al procesar') : null,
        attemptsMade: job?.attemptsMade ?? 0,
        finishedAt: finishedOn,
      };
    },
  };
}
export type JobsService = ReturnType<typeof createJobsService>;
