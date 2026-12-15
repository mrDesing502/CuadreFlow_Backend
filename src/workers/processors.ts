import type { Processor } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import type { QueueName } from '../config/env.js';
import { jobPayloadSchemas } from '../lib/queue/queues.js';

/**
 * Procesadores por cola. En F0 son esqueletos: validan el payload y no hacen trabajo.
 * F1 (normalize, maintenance), F3 (match) y F5 (export) los reemplazan.
 */
export function createProcessors(log: Logger): Record<QueueName, Processor> {
  const placeholder =
    (queue: QueueName): Processor =>
    async (job) => {
      const parsed = jobPayloadSchemas[queue].safeParse(job.data);
      if (!parsed.success) throw new UnrecoverableError('payload inválido');
      if (queue === 'maintenance') {
        log.debug({ jobId: job.id, queue }, 'maintenance: sin tareas todavía');
        return;
      }
      throw new UnrecoverableError(`la cola ${queue} aún no está implementada`);
    };
  return {
    normalize: placeholder('normalize'),
    match: placeholder('match'),
    export: placeholder('export'),
    maintenance: placeholder('maintenance'),
  };
}
