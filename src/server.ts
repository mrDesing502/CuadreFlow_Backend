import { createServer } from 'node:http';
import { loadEnv } from './config/env.js';
import { createLogger } from './config/logger.js';
import { connectMongo, disconnectMongo } from './lib/db/mongo.js';
import { createRedis } from './lib/queue/redis.js';
import { closeQueues, createQueues } from './lib/queue/queues.js';
import { createShutdown } from './lib/shutdown.js';
import { createApp } from './app.js';

const env = loadEnv();
const logger = createLogger(env, { proc: 'api' });
const shutdown = createShutdown(logger, env.SHUTDOWN_TIMEOUT_MS);
shutdown.listen();

let shuttingDown = false;

await connectMongo(env.MONGO_URI, logger);
const redis = createRedis(env.REDIS_URL);
const bullConnection = createRedis(env.REDIS_URL, { forBullmq: true });
// Las colas se inyectarán en los módulos de F1+ (imports, reconciliations, exports).
const queues = createQueues(bullConnection);

const app = createApp({ env, logger, redis, isShuttingDown: () => shuttingDown });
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
shutdown.register('queues', () => closeQueues(queues));
shutdown.register('redis', async () => {
  await Promise.all([redis.quit(), bullConnection.quit()]);
});
shutdown.register('mongo', disconnectMongo);
