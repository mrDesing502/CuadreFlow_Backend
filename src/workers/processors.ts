import type { Processor } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import type { Env, QueueName } from '../config/env.js';
import { jobPayloadSchemas, type Queues } from '../lib/queue/queues.js';
import { createNormalizeProcessor } from './normalize/processor.js';
import { createMaintenanceProcessor } from './maintenance/processor.js';

export interface ProcessorDeps {
  env: Pick<Env, 'UPLOAD_DIR' | 'IMPORT_MAX_ROWS' | 'UPLOAD_ORPHAN_HOURS' | 'IMPORT_STALE_HOURS'>;
  queues: Pick<Queues, 'normalize'>;
}

/**
 * Procesadores por cola. F1: `normalize` y `maintenance`. `match` (F3) y `export` (F5)
 * siguen como esqueletos que validan el payload y no hacen trabajo.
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
    match: placeholder('match'),
    export: placeholder('export'),
    maintenance: createMaintenanceProcessor({
      log,
      uploadDir: deps.env.UPLOAD_DIR,
      normalizeQueue: deps.queues.normalize,
      orphanHours: deps.env.UPLOAD_ORPHAN_HOURS,
      staleHours: deps.env.IMPORT_STALE_HOURS,
    }),
  };
}
