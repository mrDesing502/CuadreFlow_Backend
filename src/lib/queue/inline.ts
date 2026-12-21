import { randomUUID } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import type { Job, Processor } from 'bullmq';
import mongoose from 'mongoose';
import type { Logger } from 'pino';
import { JobRunModel, type JobRunDoc } from './jobRuns.model.js';
import { QUEUE_NAMES, jobPayloadSchemas, type JobLike, type JobQueue, type JobQueues, type QueueName } from './queues.js';

/** Sin latido durante este tiempo, el trabajo se da por cortado (la función murió). */
export const HEARTBEAT_STALE_MS = 2 * 60_000;
/** Latido periódico: hay tramos largos sin progreso (cierre de período, etapas del motor). */
const HEARTBEAT_MS = 20_000;
const PROGRESS_MIN_MS = 2_000;
const GENERIC_FAILURE = 'No se pudo completar el trabajo';

export interface InlineQueuesOptions {
  /** Fábrica: los procesadores necesitan las propias colas (maintenance reencola cierres). */
  factory: (queues: JobQueues) => Record<QueueName, Processor>;
  log: Logger;
  /** Mantiene viva la función hasta que termine la promesa; fuera de Vercel no hace nada. */
  runInBackground?: (task: Promise<void>) => void;
}

export interface InlineQueues extends JobQueues {
  /** Espera a los trabajos en curso de este proceso (apagado y tests). */
  drain(): Promise<void>;
}

/**
 * Colas sin BullMQ: `add` registra el trabajo en `jobruns` y ejecuta el procesador en el mismo
 * proceso, en segundo plano y con un solo intento. Un `jobId` con una ejecución viva no se relanza.
 */
export function createInlineQueues({ factory, log, runInBackground = waitUntil }: InlineQueuesOptions): InlineQueues {
  const running = new Set<Promise<void>>();

  /** false si ya hay una ejecución viva con ese id. */
  async function claim(queue: QueueName, name: string, id: string, token: string): Promise<boolean> {
    try {
      // Si el registro existe y sigue vivo, el filtro no casa y el upsert choca con el `_id`.
      await JobRunModel.updateOne(
        {
          _id: id,
          $or: [
            { state: mongoose.trusted({ $in: ['completed', 'failed'] }) },
            { heartbeatAt: mongoose.trusted({ $lt: new Date(Date.now() - HEARTBEAT_STALE_MS) }) },
          ],
        },
        {
          $set: { queue, name, token, state: 'waiting', attemptsMade: 0, heartbeatAt: new Date() },
          $unset: { progress: 1, finishedAt: 1, failedReason: 1 },
        },
        { upsert: true },
      ).exec();
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }
  }

  async function run(queue: QueueName, name: string, id: string, token: string, data: unknown): Promise<void> {
    let progress: unknown;
    let lastProgressWrite = 0;
    const save = async (set: Partial<JobRunDoc>) => {
      try {
        await JobRunModel.updateOne(
          { _id: id, token },
          { $set: { ...set, ...(progress === undefined ? {} : { progress }), heartbeatAt: new Date() } },
        ).exec();
      } catch (err) {
        log.warn({ queue, jobId: id, err }, 'no se pudo guardar el estado del trabajo');
      }
    };
    const job = {
      id,
      name,
      data,
      opts: { attempts: 1 },
      attemptsMade: 0,
      updateProgress: async (value: unknown) => {
        progress = value;
        if (Date.now() - lastProgressWrite < PROGRESS_MIN_MS) return;
        lastProgressWrite = Date.now();
        await save({});
      },
    } as unknown as Job;

    await save({ state: 'active' });
    const heartbeat = setInterval(() => void save({}), HEARTBEAT_MS);
    heartbeat.unref();
    let failed = false;
    try {
      await processors[queue](job);
    } catch (err) {
      failed = true;
      log.warn({ queue, jobId: id, err }, 'job fallido');
    } finally {
      clearInterval(heartbeat);
    }
    await save({
      state: failed ? 'failed' : 'completed',
      attemptsMade: 1,
      finishedAt: new Date(),
      ...(failed ? { failedReason: GENERIC_FAILURE } : {}),
    });
  }

  async function getJob(queue: QueueName, id: string): Promise<JobLike | undefined> {
    const doc = await JobRunModel.findOne({ _id: id, queue }).lean<JobRunDoc>().exec();
    if (!doc) return undefined;
    const final = doc.state === 'completed' || doc.state === 'failed';
    const stale = doc.heartbeatAt.getTime() < Date.now() - HEARTBEAT_STALE_MS;
    return {
      progress: doc.progress,
      attemptsMade: doc.attemptsMade,
      ...(doc.finishedAt ? { finishedOn: doc.finishedAt.getTime() } : {}),
      getState: async () => (!final && stale ? 'unknown' : doc.state),
      remove: () => JobRunModel.deleteOne({ _id: id, token: doc.token }).exec(),
    };
  }

  const createQueue = (queue: QueueName): JobQueue => ({
    async add(name, data, opts) {
      const payload = jobPayloadSchemas[queue].parse(data);
      const id = opts?.jobId ?? `${queue}-${randomUUID()}`;
      const token = randomUUID();
      if (!(await claim(queue, name, id, token))) return { id };
      const task: Promise<void> = run(queue, name, id, token, payload)
        .catch((err: unknown) => log.error({ queue, jobId: id, err }, 'error al ejecutar el trabajo'))
        .finally(() => running.delete(task));
      running.add(task);
      runInBackground(task);
      return { id };
    },
    getJob: (id) => getJob(queue, id),
  });

  const queues = Object.fromEntries(QUEUE_NAMES.map((q) => [q, createQueue(q)])) as JobQueues;
  const processors = factory(queues);

  return {
    ...queues,
    async drain() {
      // Un trabajo puede encolar otro mientras se espera.
      while (running.size > 0) await Promise.all(running);
    },
  };
}
