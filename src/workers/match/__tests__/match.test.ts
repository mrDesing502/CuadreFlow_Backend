import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import mongoose, { Types } from 'mongoose';
import { pino } from 'pino';
import request from 'supertest';
import { Worker, type Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAndLogin, setupTestApp, type TestContext } from '../../../../test/helpers.js';
import { buildDemoFiles, type DemoFiles } from '../../../../scripts/demo/generate.js';
import { ImportModel } from '../../../modules/imports/imports.model.js';
import { TemplateModel, type TemplateDoc } from '../../../modules/templates/templates.model.js';
import { toSnapshot } from '../../../modules/templates/templates.service.js';
import { periodsRepo } from '../../../modules/periods/periods.repo.js';
import { settingsRepo } from '../../../modules/settings/settings.repo.js';
import { MatchModel } from '../../../modules/matches/matches.model.js';
import { AlertModel } from '../../../modules/alerts/alerts.model.js';
import { ReconciliationModel, RunModel } from '../../../modules/reconciliations/reconciliations.model.js';
import { createNormalizeProcessor } from '../../normalize/processor.js';
import { createMatchProcessor } from '../processor.js';
import { DiskStorage } from '../../../lib/storage/index.js';

/**
 * Integración del worker `match`: demo importado con las plantillas de sistema (F1), corrida
 * lanzada por HTTP, procesada por un Worker BullMQ real (Redis de compose) y consultada por
 * `GET /jobs/:id` y `GET /reconciliations/:id`. Cubre idempotencia, herencia de decisiones y
 * la defensa en base de datos contra el doble emparejamiento.
 */
let ctx: TestContext;
let owner: { cookie: string; businessId: string };
let other: { cookie: string; businessId: string };
let demo: DemoFiles;
let periodId = '';
const log = pino({ level: 'silent' });
let worker: Worker;

async function importDemoFile(businessId: string, templateName: string, file: Buffer) {
  const tpl = await TemplateModel.findOne({ scope: 'system', name: templateName }).lean<TemplateDoc>().orFail();
  const storedName = randomUUID();
  await writeFile(join(ctx.uploadDir, storedName), file);
  const imp = await ImportModel.create({
    businessId: new Types.ObjectId(businessId),
    periodId: new Types.ObjectId(periodId),
    source: tpl.source,
    kind: 'file',
    templateId: tpl._id,
    templateSnapshot: toSnapshot(tpl),
    fileType: tpl.fileType,
    storedName,
    fileHash: Buffer.from(randomUUID()),
    status: 'queued',
  });
  const normalize = createNormalizeProcessor({ log, uploads: new DiskStorage(ctx.uploadDir), maxRows: 200_000 });
  await normalize({ id: 'n', data: { importId: imp._id.toString() }, attemptsMade: 0, opts: { attempts: 1 }, updateProgress: async () => undefined } as unknown as Job, undefined);
}

const getJob = (id: string, cookie = owner.cookie) => request(ctx.app).get(`/api/v1/jobs/${id}`).set('Cookie', cookie);

async function waitDone(jobId: string) {
  for (let i = 0; i < 200; i++) {
    const r = await getJob(jobId);
    if (r.body.data?.state === 'completed' || r.body.data?.state === 'failed') return r.body.data as { state: string };
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('el job no terminó');
}

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await createAndLogin(ctx.app, { email: 'dueno@m.com', role: 'owner' });
  other = await createAndLogin(ctx.app, { email: 'otro@m.com', role: 'owner', businessId: '6760a0000000000000000c99' });
  demo = await buildDemoFiles({ seed: 11, sales: 1500, difficulty: 'default', period: '2026-11' });
  periodId = (await periodsRepo.ensureByKey(owner.businessId, '2026-11'))._id.toString();
  await settingsRepo.upsertMatching(new Types.ObjectId(owner.businessId), { commissions: demo.data.truth.commissions });
  worker = new Worker('match', createMatchProcessor({ log }), { connection: ctx.bull, concurrency: 1 });
}, 120_000);
afterAll(async () => {
  await worker.close();
  await ctx.close();
});

describe('POST /reconciliations', () => {
  it('exige sesión, valida el body (strict) y pide imports procesados', async () => {
    expect((await request(ctx.app).post('/api/v1/reconciliations').send({ periodId })).status).toBe(401);
    const extra = await request(ctx.app).post('/api/v1/reconciliations').set('Cookie', owner.cookie).send({ periodId, x: 1 });
    expect(extra.status).toBe(400);
    const empty = await request(ctx.app).post('/api/v1/reconciliations').set('Cookie', owner.cookie).send({ periodId });
    expect(empty.status).toBe(409);
    expect(empty.body.error.code).toBe('INVALID_STATE');
    const foreign = await request(ctx.app).post('/api/v1/reconciliations').set('Cookie', other.cookie).send({ periodId });
    expect(foreign.status).toBe(404);
  });

  it('encola el job match-<rec>-<run>, el worker concilia y GET /jobs/:id deja de dar 404', async () => {
    await importDemoFile(owner.businessId, 'Banco genérico CSV — débito/crédito', demo.bankCsv);
    await importDemoFile(owner.businessId, 'Ventas genérico XLSX', demo.salesXlsx);

    const res = await request(ctx.app).post('/api/v1/reconciliations').set('Cookie', owner.cookie).send({ periodId });
    expect(res.status).toBe(202);
    const { reconciliationId, runId, jobId } = res.body.data as { reconciliationId: string; runId: string; jobId: string };
    expect(jobId).toBe(`match-${reconciliationId}-${runId}`);
    expect(res.headers.location).toBe(`/api/v1/jobs/${jobId}`);

    // Otra corrida del mismo período mientras esta sigue en cola → 409.
    const dup = await request(ctx.app).post('/api/v1/reconciliations').set('Cookie', owner.cookie).send({ periodId });
    expect([202, 409]).toContain(dup.status);
    if (dup.status === 409) expect(dup.body.error.code).toBe('CONFLICT');

    expect((await waitDone(jobId)).state).toBe('completed');
    expect((await getJob(jobId, other.cookie)).status).toBe(404);

    const rec = await request(ctx.app).get(`/api/v1/reconciliations/${reconciliationId}`).set('Cookie', owner.cookie);
    expect(rec.status).toBe(200);
    expect(rec.body.data.activeRunId).toBe(runId);
    const stats = rec.body.data.activeRun.stats;
    expect(stats.matches).toBeGreaterThan(100);
    expect(stats.autoMatches).toBeGreaterThan(stats.suggestedMatches);
    expect(stats.durationMs).toBeGreaterThan(0);
    expect((await request(ctx.app).get(`/api/v1/reconciliations/${reconciliationId}`).set('Cookie', other.cookie)).status).toBe(404);

    // Matches con breakdown y montos desnormalizados; alertas tipificadas con motivo.
    const m = await MatchModel.findOne({ runId, status: 'auto' }).lean().orFail();
    expect(m.breakdown).toHaveProperty('amount.weight', 45);
    expect(m.businessId.toString()).toBe(owner.businessId);
    const types = await AlertModel.distinct('type', { runId });
    expect(types).toEqual(expect.arrayContaining(['pago_no_reportado', 'venta_sin_cobro', 'monto_alterado', 'duplicado']));
    const altered = await AlertModel.findOne({ runId, type: 'monto_alterado' }).lean().orFail();
    expect(altered.matchId).toBeDefined();
    expect(altered.reason.message).toMatch(/diferencia/);
  }, 60_000);
});

describe('re-ejecución', () => {
  it('es idempotente, hereda confirmados/rechazados y reemplaza la corrida anterior', async () => {
    const rec = await ReconciliationModel.findOne({ businessId: new Types.ObjectId(owner.businessId) }).lean().orFail();
    const run1 = rec.activeRunId as Types.ObjectId;
    const [toConfirm, toReject] = await MatchModel.find({ runId: run1, status: 'suggested', pass: mongoose.trusted({ $ne: 'P5' }) }).limit(2).lean();
    expect(toConfirm && toReject).toBeTruthy();
    if (!toConfirm || !toReject) return;
    await MatchModel.updateOne({ _id: toConfirm._id }, { $set: { status: 'confirmed' } });
    await MatchModel.updateOne({ _id: toReject._id }, { $set: { status: 'rejected', active: false } });
    const counts1 = { m: await MatchModel.countDocuments({ runId: run1 }), a: await AlertModel.countDocuments({ runId: run1 }) };

    const res = await request(ctx.app).post(`/api/v1/reconciliations/${rec._id.toString()}/rerun`).set('Cookie', owner.cookie).send({});
    expect(res.status).toBe(202);
    const { runId: run2, jobId } = res.body.data as { reconciliationId: string; runId: string; jobId: string };
    // Restos de un intento anterior de la misma corrida: se borran al empezar.
    await MatchModel.collection.insertOne({ businessId: new Types.ObjectId(owner.businessId), runId: new Types.ObjectId(run2), stray: true });
    expect((await waitDone(jobId)).state).toBe('completed');

    // `stray` no está en el esquema (strictQuery lo descartaría): se cuenta con el driver.
    expect(await MatchModel.collection.countDocuments({ runId: new Types.ObjectId(run2), stray: true })).toBe(0);
    const inherited = await MatchModel.findOne({ runId: run2, inheritedFrom: toConfirm._id }).lean().orFail();
    expect(inherited).toMatchObject({ pass: 'manual', status: 'confirmed' });
    expect(await MatchModel.countDocuments({ runId: run2, pairKey: toReject.pairKey })).toBe(0);
    // Mismo input, mismas decisiones salvo la rechazada: conteos casi idénticos (determinismo).
    expect(Math.abs((await MatchModel.countDocuments({ runId: run2 })) - counts1.m)).toBeLessThanOrEqual(2);
    expect(Math.abs((await AlertModel.countDocuments({ runId: run2 })) - counts1.a)).toBeLessThanOrEqual(4);

    const old = await RunModel.findById(run1).lean().orFail();
    expect(old.status).toBe('superseded');
    expect(old.expiresAt).toBeInstanceOf(Date);
    // Los hijos de la corrida reemplazada caducan con ella (updateMany tras publicar).
    let pending = -1;
    for (let i = 0; i < 50 && pending !== 0; i++) {
      pending = await MatchModel.countDocuments({ runId: run1, expiresAt: mongoose.trusted({ $exists: false }) });
      if (pending) await new Promise((r) => setTimeout(r, 100));
    }
    expect(pending).toBe(0);
    const after = await ReconciliationModel.findById(rec._id).lean().orFail();
    expect(after.activeRunId?.toString()).toBe(run2);

    // Repetir el job ya terminado no hace nada (idempotente).
    const processor = createMatchProcessor({ log });
    const again = await processor(
      { id: jobId, data: { reconciliationId: rec._id.toString(), runId: run2 }, attemptsMade: 0, opts: { attempts: 2 }, updateProgress: async () => undefined } as unknown as Job,
      undefined,
    );
    expect(again).toMatchObject({ status: 'skipped' });
  }, 60_000);

  it('la base de datos impide que una transacción quede en dos matches activos (03 §2.5)', async () => {
    const m = await MatchModel.findOne({ status: 'auto', active: true, expiresAt: mongoose.trusted({ $exists: false }) }).lean().orFail();
    const { _id: _ignored, ...copy } = m;
    void _ignored;
    await expect(MatchModel.collection.insertOne({ ...copy, pairKey: Buffer.from(randomUUID()) })).rejects.toMatchObject({ code: 11000 });
  });
});
