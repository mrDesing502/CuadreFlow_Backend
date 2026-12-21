import { Queue, type ConnectionOptions, type DefaultJobOptions } from 'bullmq';
import { z } from 'zod';
import { QUEUE_NAMES, type QueueName } from '../../config/env.js';

export { QUEUE_NAMES, type QueueName };

const objectId = z.string().regex(/^[a-f0-9]{24}$/);

/** Los jobs solo transportan IDs (04, requisito 8); el dato vive en Mongo. */
export const jobPayloadSchemas = {
  normalize: z.object({ importId: objectId, requestId: z.string().optional() }).strict(),
  match: z
    .object({ reconciliationId: objectId, runId: objectId, requestId: z.string().optional() })
    .strict(),
  export: z.object({ exportId: objectId, requestId: z.string().optional() }).strict(),
  /** `{}` = barrido horario; `closePeriod` = cierre de período (F4, 02 §4.3). */
  maintenance: z.union([
    z.object({}).strict(),
    z.object({ task: z.literal('purgeRetention') }).strict(),
    z.object({ task: z.literal('closePeriod'), periodId: objectId, requestId: z.string().optional() }).strict(),
  ]),
} satisfies Record<QueueName, z.ZodType>;

export type JobPayload<Q extends QueueName> = z.infer<(typeof jobPayloadSchemas)[Q]>;

const retention = {
  removeOnComplete: { age: 86_400, count: 1000 },
  removeOnFail: { age: 7 * 86_400 },
};

/** Opciones por cola (01 §2.1). */
export const defaultJobOptions: Record<QueueName, DefaultJobOptions> = {
  normalize: { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, ...retention },
  match: { attempts: 2, backoff: { type: 'exponential', delay: 10_000 }, ...retention },
  export: { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, ...retention },
  maintenance: { attempts: 1, ...retention },
};

/**
 * jobId determinista: BullMQ rechaza duplicados (doble clic, reintentos del cliente).
 * Separador `-` y no `:` (01 §2.2): BullMQ ≥5 lanza "Custom Id cannot contain :".
 */
export const jobIds = {
  normalize: (p: JobPayload<'normalize'>) => `normalize-${p.importId}`,
  match: (p: JobPayload<'match'>) => `match-${p.reconciliationId}-${p.runId}`,
  export: (p: JobPayload<'export'>) => `export-${p.exportId}`,
  closePeriod: (periodId: string, version: number) => `close-${periodId}-v${version}`,
};

export type Queues = Record<QueueName, Queue>;

/** Lo que usan los servicios y `maintenance` de un trabajo, con BullMQ o `inline`. */
export interface JobLike {
  progress: unknown;
  attemptsMade: number;
  finishedOn?: number;
  getState(): Promise<string>;
  remove(): Promise<unknown>;
}

/** Contrato mínimo común: lo cumplen `Queue` de BullMQ y las colas de `inline.ts`. */
export interface JobQueue {
  add(name: string, data: unknown, opts?: { jobId?: string }): Promise<unknown>;
  getJob(id: string): Promise<JobLike | undefined>;
}

export type JobQueues = Record<QueueName, JobQueue>;

export function createQueues(connection: ConnectionOptions): Queues {
  const entries = QUEUE_NAMES.map(
    (name) => [name, new Queue(name, { connection, defaultJobOptions: defaultJobOptions[name] })] as const,
  );
  return Object.fromEntries(entries) as Queues;
}

export async function closeQueues(queues: Queues): Promise<void> {
  await Promise.all(Object.values(queues).map((q) => q.close()));
}
