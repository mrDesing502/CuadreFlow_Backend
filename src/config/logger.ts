import { pino, type Logger, type LoggerOptions } from 'pino';
import type { Env } from './env.js';

/** Rutas que nunca deben llegar a los logs (04: PII financiera, cookies, credenciales). */
export const REDACT_PATHS = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.raw',
  '*.account',
  '*.accountNumber',
  '*.payerName',
  '*.name',
  '*.amount',
  '*.amountCents',
];

const MAX_MSG = 500;

/** Quita lo que pueda llevar datos de filas: de la primera `{` a la última `}` (o al final), con anidadas (valores de clave E11000, documentos). */
function safeMessage(msg: string): string {
  const cut = msg.replace(/\{[\s\S]*\}|\{[\s\S]*$/, '{…}');
  return cut.length > MAX_MSG ? `${cut.slice(0, MAX_MSG)}…` : cut;
}

/**
 * Serializador `err`: solo tipo, código, mensaje sin valores y stack. Los errores de lote de Mongo
 * traen `writeErrors[].op`, `result`, `insertedDocs`… con filas financieras completas: nunca se copian.
 */
export function errSerializer(err: unknown, depth = 0): Record<string, unknown> | unknown {
  if (!(err instanceof Error)) return err;
  const msg = safeMessage(err.message);
  const out: Record<string, unknown> = { type: err.name || err.constructor.name, message: msg };
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') out.code = code;
  const we = (err as { writeErrors?: unknown }).writeErrors;
  if (Array.isArray(we)) {
    out.writeErrors = we.length;
    const codes = [...new Set(we.map((w: { code?: unknown }) => w?.code).filter((c) => typeof c === 'number'))];
    if (codes.length) out.writeErrorCodes = codes;
  }
  if (err.stack) out.stack = err.message ? err.stack.replace(err.message, () => msg) : err.stack;
  if (err.cause !== undefined && depth < 2) out.cause = errSerializer(err.cause, depth + 1);
  return out;
}

/** Para pino-http: ignora el serializador del logger y entrega el error ya serializado, con el original en `raw`. */
export function httpErrSerializer(e: { raw?: unknown }): unknown {
  return errSerializer(e.raw ?? e);
}

export function createLogger(env: Pick<Env, 'LOG_LEVEL' | 'NODE_ENV'>, base: Record<string, unknown> = {}): Logger {
  const opts: LoggerOptions = {
    level: env.LOG_LEVEL,
    base: { ...base },
    serializers: { err: (e: unknown) => errSerializer(e) },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  if (env.NODE_ENV === 'development') {
    return pino({ ...opts, transport: { target: 'pino-pretty', options: { singleLine: true } } });
  }
  return pino(opts);
}
