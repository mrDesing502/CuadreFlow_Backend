import { createServer } from 'node:http';
import { loadEnv } from './config/env.js';
import { createLogger } from './config/logger.js';
import { connectMongo, disconnectMongo } from './lib/db/mongo.js';
import { createRedis } from './lib/queue/redis.js';
import { closeQueues, createQueues, type JobQueues } from './lib/queue/queues.js';
import { createInlineQueues } from './lib/queue/inline.js';
import { createProcessors } from './workers/processors.js';
import { createShutdown } from './lib/shutdown.js';
import { createApp } from './app.js';
import { createStorages } from './lib/storage/index.js';
import { seedSystemTemplates } from './modules/templates/templates.seeds.js';

const env = loadEnv();
const logger = createLogger(env, { proc: 'api' });
const shutdown = createShutdown(logger, env.SHUTDOWN_TIMEOUT_MS);
shutdown.listen();

let shuttingDown = false;

await connectMongo(env.MONGO_URI, logger);
const storage = createStorages(env);
await storage.init();
await seedSystemTemplates();
const redis = createRedis(env.REDIS_URL);

/** BullMQ (con su conexión) o ejecución en este proceso con estado en Mongo. */
function createJobRuntime(): { queues: JobQueues; close: () => Promise<void> } {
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
const jobs = createJobRuntime();

const app = createApp({ env, logger, redis, queues: jobs.queues, storage, isShuttingDown: () => shuttingDown });
const server = createServer(app);
server.listen(env.PORT, () => logger.info({ port: env.PORT }, 'API escuchando'));

// Orden de cierre (01 §2.5).
shutdown.register('ready=false', () => {
  shuttingDown = true;
});
shutdown.register('http', async () => {
  server.closeIdleConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
shutdown.register('queues', jobs.close);
shutdown.register('redis', async () => {
  await redis.quit();
});
shutdown.register('mongo', disconnectMongo);
