import { z } from 'zod';

/**
 * Único lugar que lee process.env (01 §4.1). Falla al arrancar si falta un secreto
 * o el origen CORS (04, requisito 3).
 */

const QUEUE_NAMES = ['normalize', 'match', 'export', 'maintenance'] as const;

const csv = (s: string) =>
  s
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

const urlWithPassword = (protocols: string[], what: string) =>
  z
    .string()
    .min(1)
    .refine((v) => {
      try {
        const u = new URL(v);
        return protocols.includes(u.protocol);
      } catch {
        return false;
      }
    }, `${what}: URL no válida`);

const hasPassword = (v: string) => {
  try {
    return new URL(v).password.length >= 12;
  } catch {
    return false;
  }
};

const trustProxy = z
  .string()
  .min(1, 'TRUST_PROXY es obligatorio y explícito ("false", número de saltos o IPs)')
  .transform((v): boolean | number | string[] => {
    if (v === 'false') return false;
    if (/^\d{1,2}$/.test(v)) return Number(v);
    return csv(v);
  });

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    TRUST_PROXY: trustProxy,
    CORS_ORIGINS: z
      .string()
      .min(1, 'CORS_ORIGINS es obligatorio')
      .transform(csv)
      .pipe(
        z
          .array(
            z
              .string()
              .refine((o) => o !== '*', 'No se permite "*"')
              .refine((o) => {
                try {
                  const u = new URL(o);
                  return u.origin === o;
                } catch {
                  return false;
                }
              }, 'Cada origen debe ser esquema://host[:puerto] sin ruta'),
          )
          .min(1),
      ),
    MONGO_URI: urlWithPassword(['mongodb:', 'mongodb+srv:'], 'MONGO_URI'),
    REDIS_URL: urlWithPassword(['redis:', 'rediss:'], 'REDIS_URL'),
    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(12),
    BODY_LIMIT: z.string().regex(/^\d+(kb|mb)$/).default('100kb'),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(15 * 60 * 1000),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
    LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
    /** Logins fallidos por cuenta y ventana, vengan de la IP que vengan. */
    LOGIN_ACCOUNT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(20),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(25000),
    WORKER_QUEUES: z
      .string()
      .default(QUEUE_NAMES.join(','))
      .transform(csv)
      .pipe(z.array(z.enum(QUEUE_NAMES)).min(1)),
    WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(9464),
    NORMALIZE_CONCURRENCY: z.coerce.number().int().min(1).default(2),
    MATCH_CONCURRENCY: z.coerce.number().int().min(1).default(1),
    EXPORT_CONCURRENCY: z.coerce.number().int().min(1).default(2),
    // --- Trabajos (V2) ---
    /** `bullmq`: cola en Redis y `worker.ts`. `inline`: dentro del proceso de la API (Vercel). */
    JOB_DRIVER: z.enum(['bullmq', 'inline']).default('bullmq'),
    /**
     * Secreto del cron (`GET /api/cron/maintenance`); sin él la ruta no se monta. Obligatorio con
     * JOB_DRIVER=inline en producción. Vacío cuenta como no definido.
     */
    CRON_SECRET: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(32, 'Debe tener al menos 32 caracteres').optional(),
    ),
    // --- Almacenamiento de archivos (V1) ---
    /** `disk`: UPLOAD_DIR y EXPORT_DIR. `blob`: Vercel Blob (exige BLOB_READ_WRITE_TOKEN o BLOB_STORE_ID). */
    STORAGE_DRIVER: z.enum(['disk', 'blob']).default('disk'),
    /** Token fijo del store; sin él, el SDK usa el token OIDC de la Function con BLOB_STORE_ID. */
    BLOB_READ_WRITE_TOKEN: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    BLOB_STORE_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    // --- Exportación (F5) ---
    /** Directorio de archivos exportados compartido API ↔ workers (0700). En producción, fuera del repo. */
    EXPORT_DIR: z.string().min(1).default('./var/exports'),
    /** Horas de vigencia de un export `done` antes de caducar (410). */
    EXPORT_TTL_HOURS: z.coerce.number().int().min(1).default(1),
    /** Exportaciones por usuario y hora. */
    EXPORT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(20),
    // --- Ingesta (F1; 01 §2.4 y 04 requisitos 6 y 7) ---
    /** Directorio temporal compartido API ↔ workers. Se crea con permisos 0700. En producción, fuera del repo. */
    UPLOAD_DIR: z.string().min(1).default('./var/uploads'),
    /** Tamaño máximo del archivo subido (04: 20 MB; se toma el valor más conservador entre 01 y 04). */
    MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(100).default(20),
    /** Subidas por usuario y hora (04, requisito 9). */
    UPLOAD_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
    /** Tope duro de filas por archivo (04: 200k). */
    IMPORT_MAX_ROWS: z.coerce.number().int().min(1).max(1_000_000).default(200_000),
    /** Archivos crudos sin import activo más viejos que esto se borran en `maintenance`. */
    UPLOAD_ORPHAN_HOURS: z.coerce.number().int().min(1).default(2),
    /** Imports en queued/processing más viejos que esto sin job vivo se marcan `failed`. */
    IMPORT_STALE_HOURS: z.coerce.number().int().min(1).default(24),
  })
  .superRefine((e, ctx) => {
    // En test, mongodb-memory-server no usa auth; fuera de test los secretos son obligatorios.
    if (e.NODE_ENV !== 'test' && !hasPassword(e.MONGO_URI)) {
      ctx.addIssue({ code: 'custom', path: ['MONGO_URI'], message: 'Debe incluir usuario y contraseña (≥12 caracteres)' });
    }
    if (!hasPassword(e.REDIS_URL)) {
      ctx.addIssue({ code: 'custom', path: ['REDIS_URL'], message: 'Debe incluir contraseña (≥12 caracteres)' });
    }
    if (e.NODE_ENV === 'production' && e.JOB_DRIVER === 'inline' && !e.CRON_SECRET) {
      ctx.addIssue({ code: 'custom', path: ['CRON_SECRET'], message: 'Es obligatorio con JOB_DRIVER=inline en producción' });
    }
    if (e.STORAGE_DRIVER === 'blob' && !e.BLOB_READ_WRITE_TOKEN && !e.BLOB_STORE_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['BLOB_STORE_ID'],
        message: 'Con STORAGE_DRIVER=blob hace falta BLOB_STORE_ID (OIDC) o BLOB_READ_WRITE_TOKEN',
      });
    }
    if (e.NODE_ENV === 'production' && e.CORS_ORIGINS.some((o) => !o.startsWith('https://'))) {
      ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'En producción los orígenes deben ser https' });
    }
  });

export type Env = z.output<typeof envSchema>;
export type QueueName = (typeof QUEUE_NAMES)[number];
export { QUEUE_NAMES };

export class EnvError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Variables de entorno inválidas:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvError';
  }
}

/** Parsea un objeto tipo process.env. Lanza EnvError con la lista de variables inválidas. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const r = envSchema.safeParse(source);
  if (!r.success) {
    // Nunca se imprime el valor, solo la ruta y el motivo.
    throw new EnvError(r.error.issues.map((i) => `${i.path.join('.') || '(raíz)'}: ${i.message}`));
  }
  return r.data;
}

/** Lee el entorno del proceso; lanza EnvError (serverless: la siguiente invocación reintenta). */
export function readEnv(): Env {
  return parseEnv(process.env);
}

/** Carga el entorno del proceso; si falla, escribe el motivo y sale con código 1. */
export function loadEnv(): Env {
  try {
    return readEnv();
  } catch (err) {
    if (err instanceof EnvError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}
