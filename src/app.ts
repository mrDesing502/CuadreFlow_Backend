import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express, type Request } from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import type { Env } from './config/env.js';
import { httpErrSerializer } from './config/logger.js';
import { errorHandler, notFoundHandler } from './lib/http/errorHandler.js';
import { genRequestId } from './lib/http/requestId.js';
import { corsWhitelist, verifyOrigin } from './lib/http/security.js';
import { redisRateLimit } from './lib/http/rateLimit.js';
import { pingMongo } from './lib/db/mongo.js';
import { pingRedis } from './lib/queue/redis.js';
import { cronRoutes } from './modules/cron/cron.routes.js';
import { createSessionStore } from './modules/auth/session.store.js';
import { loginEmailHash, requireAuth } from './modules/auth/auth.middleware.js';
import { createAuthService } from './modules/auth/auth.service.js';
import { createAuthController } from './modules/auth/auth.controller.js';
import { authPrivateRoutes, authPublicRoutes } from './modules/auth/auth.routes.js';
import type { JobQueues } from './lib/queue/queues.js';
import { singleFileUpload } from './lib/files/upload.js';
import { createStorages, type Storages } from './lib/storage/index.js';
import { BlobDirectUploads, type DirectUploads } from './lib/storage/direct.js';
import { templatesRoutes } from './modules/templates/templates.routes.js';
import { createImportsService } from './modules/imports/imports.service.js';
import { createImportsController } from './modules/imports/imports.controller.js';
import { importsRoutes } from './modules/imports/imports.routes.js';
import { createDirectImportsController, createDirectImportsService } from './modules/imports/imports.direct.js';
import { createJobsService } from './modules/jobs/jobs.service.js';
import { jobsRoutes } from './modules/jobs/jobs.routes.js';
import { createReconciliationsService } from './modules/reconciliations/reconciliations.service.js';
import { matchesRoutes } from './modules/matches/matches.routes.js';
import { periodsRoutes } from './modules/periods/periods.routes.js';
import { createPeriodsCloseService } from './modules/periods/periods.service.js';
import { aliasesRoutes } from './modules/aliases/aliases.routes.js';
import { settingsRoutes } from './modules/settings/settings.routes.js';
import { exportsRoutes, reconciliationExportsRoutes } from './modules/exports/exports.routes.js';
import { createExportsService } from './modules/exports/exports.service.js';
import { reconciliationsRoutes } from './modules/reconciliations/reconciliations.routes.js';

export type AppEnv = Pick<
  Env,
  | 'TRUST_PROXY'
  | 'CORS_ORIGINS'
  | 'BODY_LIMIT'
  | 'SESSION_TTL_HOURS'
  | 'RATE_LIMIT_WINDOW_MS'
  | 'RATE_LIMIT_MAX'
  | 'LOGIN_RATE_LIMIT_MAX'
  | 'LOGIN_ACCOUNT_RATE_LIMIT_MAX'
  | 'STORAGE_DRIVER'
  | 'BLOB_READ_WRITE_TOKEN'
  | 'UPLOAD_DIR'
  | 'EXPORT_DIR'
  | 'MAX_UPLOAD_MB'
  | 'UPLOAD_RATE_LIMIT_MAX'
  | 'EXPORT_RATE_LIMIT_MAX'
  | 'CRON_SECRET'
  | 'UPLOAD_ORPHAN_HOURS'
  | 'IMPORT_STALE_HOURS'
  | 'EXPORT_TTL_HOURS'
>;

export interface AppDeps {
  env: AppEnv;
  logger: Logger;
  redis: Redis;
  /** Colas BullMQ o `inline`. Sin ellas, las rutas que encolan responden 503. */
  queues?: Pick<JobQueues, 'normalize' | 'match' | 'maintenance' | 'export'>;
  /** Almacén de subidas y exportaciones; por defecto, el que indique `env`. */
  storage?: Storages;
  /** Subida directa del navegador; por defecto, Vercel Blob si STORAGE_DRIVER=blob (con disco, ninguna). */
  directUploads?: DirectUploads | undefined;
  /** true mientras el proceso se apaga: /ready responde 503. */
  isShuttingDown?: () => boolean;
}

/** Clave de rate limit por usuario; solo detrás de requireAuth. */
const byUser = (req: Request) => `u:${req.auth?.userId ?? 'anon'}`;

/** Express sin listen (testeable con supertest). */
export function createApp({
  env,
  logger,
  redis,
  queues,
  storage = createStorages(env),
  // Mismo prefijo que `storage.uploads` de Blob: la clave subida es la que lee `localCopy`.
  directUploads = env.STORAGE_DRIVER === 'blob' && env.BLOB_READ_WRITE_TOKEN
    ? new BlobDirectUploads('uploads', env.BLOB_READ_WRITE_TOKEN)
    : undefined,
  isShuttingDown = () => false,
}: AppDeps): Express {
  const app = express();
  // Multer escribe aquí mientras recibe; el controlador mueve el archivo a `storage` y lo borra.
  const incomingDir = mkdtempSync(join(tmpdir(), 'cf-incoming-'));

  app.disable('x-powered-by');
  // Explícito (00-decisiones): con un número de saltos o IPs, req.ip no se puede falsear.
  app.set('trust proxy', env.TRUST_PROXY);
  // Sin objetos anidados en req.query (?sort[$where]=...) — 04, requisito 4.
  app.set('query parser', 'simple');

  app.use(
    pinoHttp({
      logger,
      genReqId: genRequestId,
      autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/ready' },
      serializers: {
        err: httpErrSerializer,
        // Solo la ruta: la query lleva nombres y montos (`?q=`). Tampoco se copian req.query ni las cabeceras.
        req: (req: { id: unknown; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url.split('?', 1)[0],
        }),
        // `Location` puede ser un enlace firmado de descarga: no se registra.
        res: (res: { statusCode: number; headers?: Record<string, unknown> }) => ({
          statusCode: res.statusCode,
          headers: Object.fromEntries(Object.entries(res.headers ?? {}).filter(([name]) => name !== 'location')),
        }),
      },
    }),
  );
  app.use(helmet());
  // Antes de CORS, Origin, cookies y sesión: la llama Vercel Cron con su secreto, no un navegador.
  if (env.CRON_SECRET) {
    app.use(
      '/api/cron',
      cronRoutes({
        secret: env.CRON_SECRET,
        // Solo cuentan los 401: frena la fuerza bruta sin gastar el cupo del cron legítimo.
        limiter: redisRateLimit({ redis, prefix: 'cron', windowMs: env.RATE_LIMIT_WINDOW_MS, limit: 10, countOnlyStatus: [401] }),
        maintenance: queues && {
          log: logger,
          uploads: storage.uploads,
          exports: storage.exports,
          normalizeQueue: queues.normalize,
          matchQueue: queues.match,
          maintenanceQueue: queues.maintenance,
          exportQueue: queues.export,
          orphanHours: env.UPLOAD_ORPHAN_HOURS,
          staleHours: env.IMPORT_STALE_HOURS,
          exportTtlHours: env.EXPORT_TTL_HOURS,
        },
      }),
    );
  }
  app.use(corsWhitelist(env.CORS_ORIGINS));

  // --- Sistema (públicos, sin prefijo) ---
  const started = Date.now();
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', uptimeS: Math.round((Date.now() - started) / 1000) });
  });
  app.get('/ready', async (_req, res) => {
    const [mongo, red] = await Promise.all([pingMongo(), pingRedis(redis)]);
    const ok = mongo && red && !isShuttingDown();
    res.status(ok ? 200 : 503).json({ mongo: mongo ? 'up' : 'down', redis: red ? 'up' : 'down' });
  });

  // --- API ---
  app.use(verifyOrigin(env.CORS_ORIGINS));
  app.use(express.json({ limit: env.BODY_LIMIT }));
  app.use(cookieParser());

  const sessions = createSessionStore(redis, env.SESSION_TTL_HOURS * 3600);
  const authCtrl = createAuthController(createAuthService(sessions), sessions.ttlSeconds);

  const api = express.Router();
  api.use(redisRateLimit({ redis, prefix: 'api', windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX }));
  api.use(
    '/auth',
    authPublicRoutes(
      authCtrl,
      redisRateLimit({ redis, prefix: 'login', windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.LOGIN_RATE_LIMIT_MAX }),
      // Por cuenta: frena el reparto de intentos entre muchas IPs. Solo cuentan los fallos (401).
      redisRateLimit({
        redis,
        prefix: 'login-acct',
        windowMs: env.RATE_LIMIT_WINDOW_MS,
        limit: env.LOGIN_ACCOUNT_RATE_LIMIT_MAX,
        keyGenerator: loginEmailHash,
        countOnlyStatus: [401],
      }),
    ),
  );
  // Deny-by-default: todo lo que sigue (incluidas rutas inexistentes) exige sesión.
  api.use(requireAuth(sessions));
  api.use('/auth', authPrivateRoutes(authCtrl));
  api.use('/templates', templatesRoutes());
  const importsService = createImportsService({ normalizeQueue: queues?.normalize, uploads: storage.uploads });
  api.use(
    '/imports',
    importsRoutes(
      createImportsController(importsService),
      // Subidas: por usuario y hora (04, requisito 9).
      redisRateLimit({
        redis,
        prefix: 'upload',
        windowMs: 3_600_000,
        limit: env.UPLOAD_RATE_LIMIT_MAX,
        keyGenerator: byUser,
      }),
      singleFileUpload({ dir: incomingDir, maxMb: env.MAX_UPLOAD_MB }),
      {
        ctrl: createDirectImportsController(
          createDirectImportsService({
            direct: directUploads,
            uploads: storage.uploads,
            redis,
            imports: importsService,
            maxMb: env.MAX_UPLOAD_MB,
          }),
        ),
        registerLimiter: redisRateLimit({
          redis,
          prefix: 'upload-register',
          windowMs: 3_600_000,
          limit: env.UPLOAD_RATE_LIMIT_MAX,
          keyGenerator: byUser,
        }),
      },
    ),
  );
  const exportsService = createExportsService({ exportQueue: queues?.export, exports: storage.exports });
  // Antes que /reconciliations/:id para que `/:id/exports` no se pierda en otro router.
  api.use(
    '/reconciliations',
    reconciliationExportsRoutes(
      exportsService,
      redisRateLimit({ redis, prefix: 'export', windowMs: 3_600_000, limit: env.EXPORT_RATE_LIMIT_MAX, keyGenerator: byUser }),
    ),
  );
  api.use('/exports', exportsRoutes(exportsService));
  api.use('/reconciliations', reconciliationsRoutes(createReconciliationsService({ matchQueue: queues?.match })));
  api.use('/matches', matchesRoutes());
  api.use('/aliases', aliasesRoutes());
  api.use('/settings', settingsRoutes());
  api.use('/periods', periodsRoutes(createPeriodsCloseService({ maintenanceQueue: queues?.maintenance })));
  api.use('/jobs', jobsRoutes(createJobsService({ normalizeQueue: queues?.normalize, matchQueue: queues?.match, maintenanceQueue: queues?.maintenance, exportQueue: queues?.export })));
  api.use(notFoundHandler);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
