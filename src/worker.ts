import { createServer } from 'node:http';
import { Worker } from 'bullmq';
import { loadEnv, type QueueName } from './config/env.js';
import { createLogger } from './config/logger.js';
import { connectMongo, disconnectMongo, pingMongo } from './lib/db/mongo.js';
import { createRedis, pingRedis } from './lib/queue/redis.js';
import { closeQueues, createQueues } from './lib/queue/queues.js';
import { createShutdown } from './lib/shutdown.js';
import { createProcessors } from './workers/processors.js';
import { createStorages } from './lib/storage/index.js';

/** Entrypoint de workers: WORKER_QUEUES=normalize,match,export,maintenance (01 §2). */
const env = loadEnv();
if (env.JOB_DRIVER === 'inline') {
  process.stderr.write('JOB_DRIVER=inline: la API ejecuta los trabajos y el worker no se usa. Para usarlo, JOB_DRIVER=bullmq.\n');
  process.exit(1);
}
const logger = createLogger(env, { proc: 'worker', queues: env.WORKER_QUEUES });
const shutdown = createShutdown(logger, env.SHUTDOWN_TIMEOUT_MS);
shutdown.listen();

await connectMongo(env.MONGO_URI, logger);
const connection = createRedis(env.REDIS_URL, { forBullmq: true });
const storage = createStorages(env);
await storage.init();
const queues = createQueues(connection);
const processors = createProcessors(logger, { env, queues, storage });

const concurrency: Record<QueueName, number> = {
  normalize: env.NORMALIZE_CONCURRENCY,
  match: env.MATCH_CONCURRENCY,
  export: env.EXPORT_CONCURRENCY,
  maintenance: 1,
};

const workers = env.WORKER_QUEUES.map((name) => {
  const w = new Worker(name, processors[name], {
    connection,
    concurrency: concurrency[name],
    lockDuration: 30_000,
    stalledInterval: 30_000,
    maxStalledCount: 1,
  });
  w.on('failed', (job, err) => logger.warn({ queue: name, jobId: job?.id, err }, 'job fallido'));
  w.on('error', (err) => logger.error({ queue: name, err }, 'error del worker'));
  return w;
});

if (env.WORKER_QUEUES.includes('maintenance')) {
  // Repetible cada hora (01 §2.1); upsert evita duplicar el scheduler entre reinicios.
  await queues.maintenance.upsertJobScheduler('maintenance-hourly', { every: 3_600_000 }, { name: 'sweep', data: {} });
  // Purga diaria por retención (02 §5.1, F4 4.3b).
  await queues.maintenance.upsertJobScheduler('maintenance-purge-daily', { every: 86_400_000 }, { name: 'purge', data: { task: 'purgeRetention' } });
}
logger.info('workers iniciados');

// Mini servidor de salud para el orquestador (01 §4.3).
let shuttingDown = false;
const health = createServer((req, res) => {
  void (async () => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    if (req.url === '/ready') {
      const [m, r] = await Promise.all([pingMongo(), pingRedis(connection)]);
      const ok = m && r && !shuttingDown;
      res
        .writeHead(ok ? 200 : 503, { 'content-type': 'application/json' })
        .end(JSON.stringify({ mongo: m ? 'up' : 'down', redis: r ? 'up' : 'down' }));
      return;
    }
    res.writeHead(404).end();
  })();
});
health.listen(env.WORKER_HEALTH_PORT, '127.0.0.1');

shutdown.register('ready=false', () => {
  shuttingDown = true;
});
// worker.close() deja de tomar jobs y espera al actual; si vence el timeout global,
// el job queda stalled y se re-ejecuta de forma idempotente.
shutdown.register('workers', async () => {
  await Promise.all(workers.map((w) => w.close()));
});
shutdown.register('queues', () => closeQueues(queues));
shutdown.register('health', () => new Promise<void>((resolve) => health.close(() => resolve())));
shutdown.register('redis', async () => {
  await connection.quit();
});
shutdown.register('mongo', disconnectMongo);
