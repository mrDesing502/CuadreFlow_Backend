import type { Express } from 'express';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Env } from './config/env.js';
import { connectMongo, disconnectMongo, type MongoPoolOptions } from './lib/db/mongo.js';
import { createRedis } from './lib/queue/redis.js';
import { closeQueues, createQueues, type JobQueues } from './lib/queue/queues.js';
import { createInlineQueues } from './lib/queue/inline.js';
import { createProcessors } from './workers/processors.js';
import { createApp } from './app.js';
import { createStorages, type Storages } from './lib/storage/index.js';
import { seedSystemTemplates } from './modules/templates/templates.seeds.js';

export interface BootstrapOptions {
  env: Env;
  logger: Logger;
  mongo?: MongoPoolOptions;
  /**
   * Falla el arranque si Redis no responde (serverless). Si no, el store del rate limit podría quedar
   * inutilizado durante toda la vida de la instancia al no poder cargar sus scripts.
   */
  waitForRedis?: boolean;
  isShuttingDown?: () => boolean;
}

export interface Runtime {
  app: Express;
  redis: Redis;
  /** Espera los trabajos en curso (inline) o cierra las colas BullMQ. */
  closeJobs: () => Promise<void>;
}

/** BullMQ (con su conexión) o ejecución en este proceso con estado en Mongo. */
function createJobRuntime(env: Env, logger: Logger, storage: Storages): { queues: JobQueues; close: () => Promise<void> } {
  if (env.JOB_DRIVER === 'inline') {
    const inline = createInlineQueues({
      factory: (queues) => createProcessors(logger, { env, queues, storage }),
      log: logger,
    });
    return { queues: inline, close: () => inline.drain() };
  }
  const connection = createRedis(env.REDIS_URL, { forBullmq: true });
  const queues = createQueues(connection);
  return {
    queues,
    close: async () => {
      await closeQueues(queues);
      await connection.quit();
    },
  };
}

/** Conexiones, colas y app sin `listen`: lo comparten `server.ts` y la función de Vercel. */
export async function bootstrap({ env, logger, mongo, waitForRedis, isShuttingDown }: BootstrapOptions): Promise<Runtime> {
  let redis: Redis | undefined;
  try {
    await connectMongo(env.MONGO_URI, logger, mongo);
    const storage = createStorages(env);
    await storage.init();
    await seedSystemTemplates();
    redis = createRedis(env.REDIS_URL);
    // ioredis reconecta solo (Upstash cierra las conexiones inactivas); se registra sin tumbar nada.
    redis.on('error', (err) => logger.warn({ err }, 'error de redis'));
    if (waitForRedis) await redis.ping();
    const jobs = createJobRuntime(env, logger, storage);
    const app = createApp({
      env,
      logger,
      redis,
      queues: jobs.queues,
      storage,
      ...(isShuttingDown ? { isShuttingDown } : {}),
    });
    return { app, redis, closeJobs: jobs.close };
  } catch (err) {
    redis?.disconnect();
    await disconnectMongo().catch(() => undefined);
    throw err;
  }
}
