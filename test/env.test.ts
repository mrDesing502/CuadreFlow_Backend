import { describe, expect, it } from 'vitest';
import { EnvError, parseEnv } from '../src/config/env.js';

const valid = {
  NODE_ENV: 'development',
  TRUST_PROXY: '1',
  CORS_ORIGINS: 'http://localhost:5173, https://app.ejemplo.com',
  MONGO_URI: 'mongodb://app:contrasena-larga@127.0.0.1:27017/cf?replicaSet=rs0',
  REDIS_URL: 'redis://:contrasena-larga@127.0.0.1:6379/0',
};

const issuesOf = (src: Record<string, string | undefined>) => {
  try {
    parseEnv(src);
    return [];
  } catch (e) {
    if (e instanceof EnvError) return e.issues;
    throw e;
  }
};

describe('env', () => {
  it('acepta un entorno completo y aplica valores por defecto', () => {
    const env = parseEnv(valid);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:5173', 'https://app.ejemplo.com']);
    expect(env.TRUST_PROXY).toBe(1);
    expect(env.PORT).toBe(4000);
    expect(env.WORKER_QUEUES).toEqual(['normalize', 'match', 'export', 'maintenance']);
  });

  it.each([
    ['CORS_ORIGINS', { CORS_ORIGINS: undefined }],
    ['CORS_ORIGINS', { CORS_ORIGINS: '*' }],
    ['CORS_ORIGINS', { CORS_ORIGINS: 'http://localhost:5173/ruta' }],
    ['TRUST_PROXY', { TRUST_PROXY: undefined }],
    ['MONGO_URI', { MONGO_URI: undefined }],
    ['MONGO_URI', { MONGO_URI: 'mongodb://127.0.0.1:27017/cf' }],
    ['REDIS_URL', { REDIS_URL: 'redis://127.0.0.1:6379' }],
    ['WORKER_QUEUES', { WORKER_QUEUES: 'normalize,otra' }],
  ])('falla si %s falta o no es válido', (key, patch) => {
    const issues = issuesOf({ ...valid, ...patch });
    expect(issues.some((i) => i.startsWith(key))).toBe(true);
  });

  it('STORAGE_DRIVER: disk por defecto; blob exige BLOB_STORE_ID o el token', () => {
    expect(parseEnv(valid).STORAGE_DRIVER).toBe('disk');
    expect(issuesOf({ ...valid, STORAGE_DRIVER: 'blob' }).some((i) => i.startsWith('BLOB_STORE_ID'))).toBe(true);
    expect(issuesOf({ ...valid, STORAGE_DRIVER: 'blob', BLOB_STORE_ID: '', BLOB_READ_WRITE_TOKEN: '' })).toHaveLength(1);
    expect(issuesOf({ ...valid, STORAGE_DRIVER: 'blob', BLOB_STORE_ID: 'store_x' })).toEqual([]);
    expect(issuesOf({ ...valid, STORAGE_DRIVER: 'blob', BLOB_READ_WRITE_TOKEN: 'x' })).toEqual([]);
    expect(issuesOf({ ...valid, STORAGE_DRIVER: 's3' }).some((i) => i.startsWith('STORAGE_DRIVER'))).toBe(true);
  });

  it('CRON_SECRET: opcional, ≥32; obligatorio con inline en producción', () => {
    expect(parseEnv({ ...valid, CRON_SECRET: '' }).CRON_SECRET).toBeUndefined();
    expect(issuesOf({ ...valid, CRON_SECRET: 'corto' }).some((i) => i.startsWith('CRON_SECRET'))).toBe(true);
    const prod = { ...valid, NODE_ENV: 'production', CORS_ORIGINS: 'https://app.ejemplo.com', JOB_DRIVER: 'inline' };
    expect(issuesOf(prod).some((i) => i.startsWith('CRON_SECRET'))).toBe(true);
    expect(issuesOf({ ...prod, CRON_SECRET: 'x'.repeat(32) })).toEqual([]);
  });

  it('en producción exige orígenes https', () => {
    expect(issuesOf({ ...valid, NODE_ENV: 'production' }).some((i) => i.startsWith('CORS_ORIGINS'))).toBe(true);
  });

  it('nunca incluye los valores secretos en el mensaje', () => {
    const issues = issuesOf({ ...valid, REDIS_URL: 'redis://:corta@127.0.0.1:6379' });
    expect(issues.join(' ')).not.toContain('corta');
  });
});
