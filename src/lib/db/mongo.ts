import mongoose, { type ConnectOptions } from 'mongoose';
import type { Logger } from 'pino';

// Defensa contra inyección NoSQL (04, requisito 4): `$`-operadores en filtros se
// envuelven en $eq y los campos fuera del esquema se descartan de las consultas.
mongoose.set('sanitizeFilter', true);
mongoose.set('strictQuery', true);

export type MongoPoolOptions = Pick<ConnectOptions, 'maxPoolSize' | 'maxIdleTimeMS' | 'serverSelectionTimeoutMS'>;

let listening = false;

export async function connectMongo(uri: string, log: Logger, pool: MongoPoolOptions = {}): Promise<typeof mongoose> {
  // Una sola vez: en serverless un arranque fallido se reintenta.
  if (!listening) {
    listening = true;
    mongoose.connection.on('disconnected', () => log.warn('mongo desconectado'));
    mongoose.connection.on('reconnected', () => log.info('mongo reconectado'));
  }
  const conn = await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5000,
    writeConcern: { w: 'majority' },
    ...pool,
  });
  log.info('mongo conectado');
  return conn;
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}

/** Ping con timeout para /ready. */
export async function pingMongo(timeoutMs = 1000): Promise<boolean> {
  const db = mongoose.connection.db;
  if (mongoose.connection.readyState !== 1 || !db) return false;
  try {
    await withTimeout(db.admin().ping(), timeoutMs);
    return true;
  } catch {
    return false;
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Buffer de un campo BinData leído con `lean()` (mongoose devuelve `Binary` de bson). */
export function toBuffer(v: unknown): Buffer | null {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return v;
  const b = (v as { buffer?: unknown }).buffer;
  if (b instanceof Uint8Array) return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  if (v instanceof Uint8Array) return Buffer.from(v);
  return null;
}
