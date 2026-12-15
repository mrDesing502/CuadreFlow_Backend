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
  })
  .superRefine((e, ctx) => {
    // En test, mongodb-memory-server no usa auth; fuera de test los secretos son obligatorios.
    if (e.NODE_ENV !== 'test' && !hasPassword(e.MONGO_URI)) {
      ctx.addIssue({ code: 'custom', path: ['MONGO_URI'], message: 'Debe incluir usuario y contraseña (≥12 caracteres)' });
    }
    if (!hasPassword(e.REDIS_URL)) {
      ctx.addIssue({ code: 'custom', path: ['REDIS_URL'], message: 'Debe incluir contraseña (≥12 caracteres)' });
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

/** Carga el entorno del proceso; si falla, escribe el motivo y sale con código 1. */
export function loadEnv(): Env {
  try {
    return parseEnv(process.env);
  } catch (err) {
    if (err instanceof EnvError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}
