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
}

/** Rate limit con store en Redis (04, requisito 9): compartido entre réplicas del API. */
export function redisRateLimit({ redis, prefix, windowMs, limit, keyGenerator }: Options): RateLimitRequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(keyGenerator ? { keyGenerator } : {}),
    store: new RedisStore({
      prefix: `cf:rl:${prefix}:`,
      sendCommand: (command: string, ...args: string[]) =>
        redis.call(command, ...args) as Promise<RedisReply>,
    }),
    handler: (_req, _res, next) => next(Errors.rateLimited()),
  });
}
