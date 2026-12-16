import type { Processor } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import type { Env, QueueName } from '../config/env.js';
import { jobPayloadSchemas, type Queues } from '../lib/queue/queues.js';
import { createNormalizeProcessor } from './normalize/processor.js';
import { createMaintenanceProcessor } from './maintenance/processor.js';
import { createMatchProcessor } from './match/processor.js';

export interface ProcessorDeps {
  env: Pick<Env, 'UPLOAD_DIR' | 'IMPORT_MAX_ROWS' | 'UPLOAD_ORPHAN_HOURS' | 'IMPORT_STALE_HOURS'>;
  queues: Pick<Queues, 'normalize' | 'maintenance'>;
}

/**
 * Procesadores por cola: `normalize` y `maintenance` (F1), `match` (F3). `export` (F5) sigue
 * como esqueleto que valida el payload y no hace trabajo.
 */
export function createProcessors(log: Logger, deps: ProcessorDeps): Record<QueueName, Processor> {
  const placeholder =
    (queue: QueueName): Processor =>
    async (job) => {
      const parsed = jobPayloadSchemas[queue].safeParse(job.data);
      if (!parsed.success) throw new UnrecoverableError('payload inválido');
      throw new UnrecoverableError(`la cola ${queue} aún no está implementada`);
    };
  return {
    normalize: createNormalizeProcessor({ log, uploadDir: deps.env.UPLOAD_DIR, maxRows: deps.env.IMPORT_MAX_ROWS }),
    match: createMatchProcessor({ log }),
    export: placeholder('export'),
    maintenance: createMaintenanceProcessor({
      log,
      uploadDir: deps.env.UPLOAD_DIR,
      normalizeQueue: deps.queues.normalize,
      maintenanceQueue: deps.queues.maintenance,
      orphanHours: deps.env.UPLOAD_ORPHAN_HOURS,
      staleHours: deps.env.IMPORT_STALE_HOURS,
    }),
  };
}
