import { Redis, type RedisOptions } from 'ioredis';
import { withTimeout } from '../db/mongo.js';

/**
 * Cliente para uso propio del API (sesiones, rate limit, readiness): falla rápido.
 * `forBullmq` crea la conexión que exige BullMQ (maxRetriesPerRequest: null).
 */
export function createRedis(url: string, opts: { forBullmq?: boolean } = {}): Redis {
  const base: RedisOptions = opts.forBullmq
    ? { maxRetriesPerRequest: null, enableReadyCheck: true }
    : { maxRetriesPerRequest: 2, enableOfflineQueue: true, connectTimeout: 5000 };
  return new Redis(url, base);
}

export async function pingRedis(redis: Redis, timeoutMs = 1000): Promise<boolean> {
  if (redis.status !== 'ready') return false;
  try {
    return (await withTimeout(redis.ping(), timeoutMs)) === 'PONG';
  } catch {
    return false;
  }
}
