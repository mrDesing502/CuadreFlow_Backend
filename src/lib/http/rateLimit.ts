import type { Request } from 'express';
import { rateLimit, type RateLimitRequestHandler } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import type { Redis } from 'ioredis';
import { Errors } from './errors.js';

interface Options {
  redis: Redis;
  prefix: string;
  windowMs: number;
  limit: number;
  /** Clave propia (p. ej. el usuario en subidas). Por defecto, la IP. */
  keyGenerator?: (req: Request) => string;
  /** Solo consumen cupo las respuestas con estos estados; las demás lo devuelven al terminar. */
  countOnlyStatus?: number[];
}

/** Rate limit con store en Redis (04, requisito 9): compartido entre réplicas del API. */
export function redisRateLimit({ redis, prefix, windowMs, limit, keyGenerator, countOnlyStatus }: Options): RateLimitRequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(keyGenerator ? { keyGenerator } : {}),
    ...(countOnlyStatus
      ? { skipSuccessfulRequests: true, requestWasSuccessful: (_req, res) => !countOnlyStatus.includes(res.statusCode) }
      : {}),
    store: new RedisStore({
      prefix: `cf:rl:${prefix}:`,
      sendCommand: (command: string, ...args: string[]) =>
        redis.call(command, ...args) as Promise<RedisReply>,
    }),
    handler: (_req, _res, next) => next(Errors.rateLimited()),
  });
}
