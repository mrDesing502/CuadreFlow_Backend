import type { Queue } from 'bullmq';
import { Errors } from '../../lib/http/errors.js';
import { importsRepo } from '../imports/imports.repo.js';
import type { ImportStatus } from '../imports/imports.model.js';

export interface JobsDeps {
  normalizeQueue?: Pick<Queue, 'getJob'>;
}

type JobState = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed';

const fromImportStatus: Record<ImportStatus, JobState> = {
  queued: 'waiting',
  processing: 'active',
  done: 'completed',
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
  return {
    async get(businessId: string, id: string) {
      const [queue, resourceId] = id.split('-') as [string, string];
      // match (F3) y export (F5) aún no tienen recursos: deny-by-default.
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
