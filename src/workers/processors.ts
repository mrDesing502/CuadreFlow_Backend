import type { Processor } from 'bullmq';
import type { Logger } from 'pino';
import type { Env, QueueName } from '../config/env.js';
import type { JobQueues } from '../lib/queue/queues.js';
import type { Storages } from '../lib/storage/index.js';
import { createNormalizeProcessor } from './normalize/processor.js';
import { createMaintenanceProcessor } from './maintenance/processor.js';
import { createMatchProcessor } from './match/processor.js';
import { createExportProcessor } from './export/processor.js';

export interface ProcessorDeps {
  env: Pick<Env, 'IMPORT_MAX_ROWS' | 'UPLOAD_ORPHAN_HOURS' | 'IMPORT_STALE_HOURS' | 'EXPORT_TTL_HOURS'>;
  queues: Pick<JobQueues, 'normalize' | 'match' | 'maintenance' | 'export'>;
  storage: Pick<Storages, 'uploads' | 'exports'>;
}

/** Procesadores por cola: `normalize` y `maintenance` (F1), `match` (F3) y `export` (F5). */
export function createProcessors(log: Logger, deps: ProcessorDeps): Record<QueueName, Processor> {
  return {
    normalize: createNormalizeProcessor({ log, uploads: deps.storage.uploads, maxRows: deps.env.IMPORT_MAX_ROWS }),
    match: createMatchProcessor({ log }),
    export: createExportProcessor({ log, exports: deps.storage.exports, ttlHours: deps.env.EXPORT_TTL_HOURS }),
    maintenance: createMaintenanceProcessor({
      log,
      uploads: deps.storage.uploads,
      normalizeQueue: deps.queues.normalize,
      maintenanceQueue: deps.queues.maintenance,
      orphanHours: deps.env.UPLOAD_ORPHAN_HOURS,
      staleHours: deps.env.IMPORT_STALE_HOURS,
      exports: deps.storage.exports,
      exportTtlHours: deps.env.EXPORT_TTL_HOURS,
      exportQueue: deps.queues.export,
      matchQueue: deps.queues.match,
    }),
  };
}
