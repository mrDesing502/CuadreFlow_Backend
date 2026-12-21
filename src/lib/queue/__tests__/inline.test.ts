import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Job, Processor } from 'bullmq';
import { pino } from 'pino';
import request from 'supertest';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bankCsv } from '../../../../test/fixtures.js';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { createApp } from '../../../app.js';
import { ImportModel } from '../../../modules/imports/imports.model.js';
import { TemplateModel } from '../../../modules/templates/templates.model.js';
import { createProcessors } from '../../../workers/processors.js';
import { createStorages } from '../../storage/index.js';
import { createInlineQueues, HEARTBEAT_STALE_MS } from '../inline.js';
import { JobRunModel } from '../jobRuns.model.js';
import { QUEUE_NAMES, type JobQueues, type QueueName } from '../queues.js';

const log = pino({ level: 'silent' });
let ctx: TestContext;
let owner: { cookie: string };
let templateId = '';

beforeAll(async () => {
  ctx = await setupTestApp();
  owner = await createAndLogin(ctx.app, { email: 'inline@t.com', role: 'owner' });
  templateId = (await TemplateModel.findOne({ name: 'Banco genérico CSV — débito/crédito' }).lean().orFail())._id.toString();
});
afterAll(async () => {
  await ctx.close();
});

const oid = () => new Types.ObjectId().toString();
/** Todas las colas con el mismo procesador de prueba. */
const stubQueues = (processor: Processor) =>
  createInlineQueues({
    log,
    factory: () => Object.fromEntries(QUEUE_NAMES.map((q) => [q, processor])) as Record<QueueName, Processor>,
  });
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const doc = (id: string) => JobRunModel.findById(id).lean().orFail();
const age = (id: string) =>
  JobRunModel.updateOne({ _id: id }, { $set: { heartbeatAt: new Date(Date.now() - HEARTBEAT_STALE_MS - 1000) } });

describe('colas inline', () => {
  it('add ejecuta el procesador en segundo plano y queda completed', async () => {
    const seen: Array<Partial<Job>> = [];
    const background: Promise<void>[] = [];
    const queues = createInlineQueues({
      log,
      runInBackground: (p) => background.push(p),
      factory: () =>
        Object.fromEntries(
          QUEUE_NAMES.map((q) => [
            q,
            async (job: Job) => {
              seen.push(job);
              await job.updateProgress({ processed: 1 });
              await job.updateProgress({ processed: 2 }); // dentro de los 2 s: se guarda al terminar
            },
          ]),
        ) as unknown as Record<QueueName, Processor>,
    });
    const importId = oid();
    const id = `normalize-${importId}`;
    await queues.normalize.add('normalize', { importId }, { jobId: id });
    expect(background).toHaveLength(1);
    await background[0];
    expect(seen[0]).toMatchObject({ id, name: 'normalize', data: { importId }, attemptsMade: 0, opts: { attempts: 1 } });
    expect(await doc(id)).toMatchObject({ state: 'completed', attemptsMade: 1, progress: { processed: 2 } });
    const job = await queues.normalize.getJob(id);
    expect(await job?.getState()).toBe('completed');
    expect(job?.finishedOn).toBeTypeOf('number');
    await job?.remove();
    expect(await queues.normalize.getJob(id)).toBeUndefined();
  });

  it('payload no válido: add rechaza y no registra nada', async () => {
    const queues = stubQueues(async () => undefined);
    await expect(queues.normalize.add('normalize', { importId: 'x' }, { jobId: 'normalize-x' })).rejects.toThrow();
    expect(await queues.normalize.getJob('normalize-x')).toBeUndefined();
  });

  it('si el procesador falla: failed con motivo genérico', async () => {
    const queues = stubQueues(async () => {
      throw new Error('secreto de una celda');
    });
    const id = `export-${oid()}`;
    await queues.export.add('export', { exportId: oid() }, { jobId: id });
    await queues.drain();
    const run = await doc(id);
    expect(run.state).toBe('failed');
    expect(run.failedReason).toBe('No se pudo completar el trabajo');
  });

  it('no relanza un jobId con ejecución viva; sí si terminó o perdió el latido', async () => {
    const gate = deferred();
    let calls = 0;
    const queues = stubQueues(async () => {
      calls++;
      await gate.promise;
    });
    const importId = oid();
    const id = `normalize-${importId}`;
    const add = () => queues.normalize.add('normalize', { importId }, { jobId: id });
    await Promise.all([add(), add()]);
    await add();
    await expect.poll(async () => (await doc(id)).state).toBe('active');
    expect(calls).toBe(1);
    await age(id);
    await add();
    await expect.poll(() => calls).toBe(2);
    gate.resolve();
    await queues.drain();
    await add();
    await queues.drain();
    expect(calls).toBe(3);
  });

  it('getJob: latido viejo sin terminar → unknown', async () => {
    const gate = deferred();
    const queues = stubQueues(() => gate.promise);
    const importId = oid();
    const id = `normalize-${importId}`;
    await queues.normalize.add('normalize', { importId }, { jobId: id });
    await expect.poll(async () => (await doc(id)).state).toBe('active');
    expect(await (await queues.normalize.getJob(id))?.getState()).toBe('active');
    await age(id);
    expect(await (await queues.normalize.getJob(id))?.getState()).toBe('unknown');
    expect(await queues.match.getJob(id)).toBeUndefined();
    gate.resolve();
    await queues.drain();
  });
});

describe('API con JOB_DRIVER=inline', () => {
  const inlineApp = (override?: Processor) => {
    const storage = createStorages(ctx.env);
    const queues = createInlineQueues({
      log,
      factory: (q: JobQueues) => ({
        ...createProcessors(log, { env: ctx.env, queues: q, storage }),
        ...(override ? { normalize: override } : {}),
      }),
    });
    return { queues, app: createApp({ env: ctx.env, logger: log, redis: ctx.redis, queues, storage }) };
  };
  const upload = (app: ReturnType<typeof createApp>, periodKey: string, ref: string) =>
    request(app)
      .post('/api/v1/imports')
      .set('Cookie', owner.cookie)
      .field('source', 'bank')
      .field('templateId', templateId)
      .field('periodKey', periodKey)
      .attach('file', Buffer.from(bankCsv([['01/12/2026', 'Depósito', ref, '', '10.00']])), {
        filename: 'b.csv',
        contentType: 'text/csv',
      });
  const getJob = (app: ReturnType<typeof createApp>, id: string) => request(app).get(`/api/v1/jobs/${id}`).set('Cookie', owner.cookie);

  it('importa de punta a punta y GET /jobs/:id responde completed', async () => {
    const { app, queues } = inlineApp();
    const res = await upload(app, '2026-12', 'A1');
    expect(res.status).toBe(202);
    await queues.drain();
    expect((await ImportModel.findById(res.body.data.importId).lean().orFail()).status).toBe('done');
    const job = await getJob(app, res.body.data.jobId);
    expect(job.body.data).toMatchObject({ state: 'completed', attemptsMade: 1, failedReason: null, progress: { phase: 'insert' } });
  });

  it('GET /jobs/:id da el progreso guardado en jobruns mientras corre', async () => {
    const gate = deferred();
    const { app, queues } = inlineApp(async (job: Job) => {
      await job.updateProgress({ phase: 'insert', processed: 7, total: null });
      await gate.promise;
    });
    const res = await upload(app, '2026-12', 'A2');
    await expect.poll(async () => (await getJob(app, res.body.data.jobId)).body.data.progress.processed).toBe(7);
    const job = await getJob(app, res.body.data.jobId);
    expect(job.body.data).toMatchObject({ state: 'active', attemptsMade: 0, failedReason: null, finishedAt: null });
    gate.resolve();
    await queues.drain();
  });

  it('un error no previsto deja el import failed, como en el último intento de BullMQ', async () => {
    const storage = createStorages(ctx.env);
    const real = createProcessors(log, { env: ctx.env, queues: ctx.queues, storage }).normalize;
    const { app, queues } = inlineApp(async (job: Job) => {
      const { storedName } = await ImportModel.findById((job.data as { importId: string }).importId).lean().orFail();
      await rm(join(ctx.uploadDir, storedName as string)); // el archivo desaparece antes de leerlo
      return real(job);
    });
    const res = await upload(app, '2026-12', 'A3');
    await queues.drain();
    const job = await getJob(app, res.body.data.jobId);
    expect(job.body.data).toMatchObject({ state: 'failed', failedReason: 'Error interno al procesar el archivo' });
    expect((await doc(res.body.data.jobId)).state).toBe('failed');
  });
});
