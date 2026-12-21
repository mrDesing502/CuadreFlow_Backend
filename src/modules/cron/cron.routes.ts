import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { withJobLock } from '../../lib/queue/lock.js';
import { runMaintenance, type MaintenanceDeps } from '../../workers/maintenance/processor.js';
import { purgeRetention } from '../periods/periods.purge.js';

export const CRON_LOCK_ID = 'cron-maintenance';

export interface CronDeps {
  secret: string;
  limiter: RequestHandler;
  /** Sin colas no hay mantenimiento posible: la ruta responde 503. */
  maintenance: MaintenanceDeps | undefined;
}

const sha256 = (v: string) => createHash('sha256').update(v).digest();

/** `Authorization: Bearer <CRON_SECRET>`, comparado en tiempo constante. */
function requireCronSecret(secret: string): RequestHandler {
  const expected = sha256(`Bearer ${secret}`);
  return (req, _res, next) => {
    next(timingSafeEqual(sha256(req.headers.authorization ?? ''), expected) ? undefined : Errors.unauthorized());
  };
}

/**
 * `GET /maintenance` (Vercel Cron usa GET): barrido y purga por retención, esperando a que terminen.
 * Si ya hay una ejecución en curso responde 200 `{alreadyRunning:true}`: una llamada repetida del
 * cron no es un fallo.
 */
export function cronRoutes({ secret, limiter, maintenance }: CronDeps): Router {
  const router = Router();
  router.get('/maintenance', limiter, requireCronSecret(secret), async (req, res) => {
    if (!maintenance) throw Errors.serviceUnavailable();
    const run = await withJobLock(CRON_LOCK_ID, async () => {
      const sweep = await runMaintenance(maintenance);
      const purge = await purgeRetention(maintenance.log);
      return { ...sweep, purge };
    });
    res.set('Cache-Control', 'no-store');
    if (!run) {
      res.json({ data: { alreadyRunning: true } });
      return;
    }
    req.log.info(run.result, 'mantenimiento por cron completado');
    res.json({ data: run.result });
  });
  return router;
}
