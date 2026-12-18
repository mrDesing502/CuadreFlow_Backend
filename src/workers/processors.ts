import type { Processor } from 'bullmq';
import type { Logger } from 'pino';
import type { Env, QueueName } from '../config/env.js';
import type { Queues } from '../lib/queue/queues.js';
import { createNormalizeProcessor } from './normalize/processor.js';
import { createMaintenanceProcessor } from './maintenance/processor.js';
import { createMatchProcessor } from './match/processor.js';
import { createExportProcessor } from './export/processor.js';

export interface ProcessorDeps {
  env: Pick<Env, 'UPLOAD_DIR' | 'IMPORT_MAX_ROWS' | 'UPLOAD_ORPHAN_HOURS' | 'IMPORT_STALE_HOURS' | 'EXPORT_DIR' | 'EXPORT_TTL_HOURS'>;
  queues: Pick<Queues, 'normalize' | 'maintenance' | 'export'>;
}

/** Procesadores por cola: `normalize` y `maintenance` (F1), `match` (F3) y `export` (F5). */
export function createProcessors(log: Logger, deps: ProcessorDeps): Record<QueueName, Processor> {
  return {
    normalize: createNormalizeProcessor({ log, uploadDir: deps.env.UPLOAD_DIR, maxRows: deps.env.IMPORT_MAX_ROWS }),
    match: createMatchProcessor({ log }),
    export: createExportProcessor({ log, exportDir: deps.env.EXPORT_DIR, ttlHours: deps.env.EXPORT_TTL_HOURS }),
    maintenance: createMaintenanceProcessor({
      log,
      uploadDir: deps.env.UPLOAD_DIR,
      normalizeQueue: deps.queues.normalize,
      maintenanceQueue: deps.queues.maintenance,
      orphanHours: deps.env.UPLOAD_ORPHAN_HOURS,
      staleHours: deps.env.IMPORT_STALE_HOURS,
      exportDir: deps.env.EXPORT_DIR,
      exportTtlHours: deps.env.EXPORT_TTL_HOURS,
      exportQueue: deps.queues.export,
    }),
  };
}
