import { createServer } from 'node:http';
import { loadEnv } from './config/env.js';
import { createLogger } from './config/logger.js';
import { disconnectMongo } from './lib/db/mongo.js';
import { createShutdown } from './lib/shutdown.js';
import { bootstrap } from './bootstrap.js';

const env = loadEnv();
const logger = createLogger(env, { proc: 'api' });
const shutdown = createShutdown(logger, env.SHUTDOWN_TIMEOUT_MS);
shutdown.listen();

let shuttingDown = false;

const { app, redis, closeJobs } = await bootstrap({ env, logger, isShuttingDown: () => shuttingDown });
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
shutdown.register('queues', closeJobs);
shutdown.register('redis', async () => {
  await redis.quit();
});
shutdown.register('mongo', disconnectMongo);
