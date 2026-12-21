import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { bootstrap, type Runtime } from './bootstrap.js';
import { readEnv } from './config/env.js';
import { createLogger, errSerializer } from './config/logger.js';
import { disconnectMongo, type MongoPoolOptions } from './lib/db/mongo.js';

/** Pocas conexiones por instancia: Atlas M0 admite 500 en total. */
const MONGO_POOL: MongoPoolOptions = { maxPoolSize: 5, maxIdleTimeMS: 60_000, serverSelectionTimeoutMS: 10_000 };

export interface VercelHandler {
  (req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Solo para tests: cierra conexiones y olvida la app. */
  close(): Promise<void>;
}

async function boot(): Promise<Runtime> {
  const env = readEnv();
  const logger = createLogger(env, { proc: 'api' });
  return bootstrap({ env, logger, mongo: MONGO_POOL, waitForRedis: true });
}

/** Arranque perezoso, una vez por instancia; si falla, la siguiente invocación reintenta. */
export function createVercelHandler(): VercelHandler {
  let pending: Promise<Runtime> | undefined;
  const runtime = () =>
    (pending ??= boot().catch((err: unknown) => {
      pending = undefined;
      throw err;
    }));

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    let app: Runtime['app'];
    try {
      ({ app } = await runtime());
    } catch (err) {
      // Puede no haber logger (entorno inválido): a stderr, con el mismo saneado.
      process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'arranque fallido', err: errSerializer(err) })}\n`);
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          error: { code: 'SERVICE_UNAVAILABLE', message: 'Servicio no disponible', requestId: randomUUID() },
        }),
      );
      return;
    }
    app(req, res);
  };

  return Object.assign(handler, {
    async close() {
      const current = pending;
      pending = undefined;
      if (!current) return;
      const { redis, closeJobs } = await current;
      await closeJobs();
      redis.disconnect();
      await disconnectMongo();
    },
  });
}
