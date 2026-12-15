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

export function createLogger(env: Pick<Env, 'LOG_LEVEL' | 'NODE_ENV'>, base: Record<string, unknown> = {}): Logger {
  const opts: LoggerOptions = {
    level: env.LOG_LEVEL,
    base: { ...base },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  if (env.NODE_ENV === 'development') {
    return pino({ ...opts, transport: { target: 'pino-pretty', options: { singleLine: true } } });
  }
  return pino(opts);
}
