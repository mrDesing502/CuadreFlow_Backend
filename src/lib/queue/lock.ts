import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { HEARTBEAT_STALE_MS } from './inline.js';
import { JobRunModel } from './jobRuns.model.js';

const HEARTBEAT_MS = 20_000;

/**
 * Lock en Mongo (colección `jobruns`) para tareas que no deben solaparse. Caduca solo: si el
 * proceso muere, a los 2 min sin latido otro puede tomarlo. Devuelve null si ya está tomado.
 */
export async function withJobLock<T>(id: string, task: () => Promise<T>): Promise<{ result: T } | null> {
  const token = randomUUID();
  try {
    // Si el lock existe y sigue vivo, el filtro no casa y el upsert choca con el `_id`.
    await JobRunModel.updateOne(
      {
        _id: id,
        $or: [
          { state: mongoose.trusted({ $in: ['completed', 'failed'] }) },
          { heartbeatAt: mongoose.trusted({ $lt: new Date(Date.now() - HEARTBEAT_STALE_MS) }) },
        ],
      },
      { $set: { queue: 'lock', name: id, token, state: 'active', heartbeatAt: new Date() } },
      { upsert: true },
    ).exec();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return null;
    throw err;
  }
  const heartbeat = setInterval(() => {
    // Un latido fallido no interrumpe la tarea.
    JobRunModel.updateOne({ _id: id, token }, { $set: { heartbeatAt: new Date() } })
      .exec()
      .catch(() => undefined);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  try {
    return { result: await task() };
  } finally {
    clearInterval(heartbeat);
    await JobRunModel.updateOne({ _id: id, token }, { $set: { state: 'completed', finishedAt: new Date() } }).exec();
  }
}
