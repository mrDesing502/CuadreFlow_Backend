import { Types } from 'mongoose';
import type { Queue } from 'bullmq';
import { Errors } from '../../lib/http/errors.js';
import { jobIds } from '../../lib/queue/queues.js';
import { importsRepo } from '../imports/imports.repo.js';
import { periodsRepo } from '../periods/periods.repo.js';
import { settingsRepo } from '../settings/settings.repo.js';
import type { ReconciliationDoc, RunDoc } from './reconciliations.model.js';
import { reconciliationsRepo, RUN_TTL_MS } from './reconciliations.repo.js';
import type { CreateReconciliationBody } from './reconciliations.schemas.js';

export interface ReconciliationsDeps {
  matchQueue?: Pick<Queue, 'add'>;
}

interface Actor {
  userId: string;
  businessId: string;
}

function toPublicRun(r: RunDoc | null) {
  if (!r) return null;
  return {
    id: r._id.toString(),
    runNo: r.runNo,
    status: r.status,
    jobId: r.jobId,
    importIds: r.importIds.map(String),
    seededFromRunId: r.seededFromRunId?.toString() ?? null,
    stats: r.stats ?? null,
    failedReason: r.failedReason ?? null,
    createdAt: (r as { createdAt?: Date }).createdAt ?? null,
    startedAt: r.startedAt ?? null,
    finishedAt: r.finishedAt ?? null,
  };
}

export function createReconciliationsService(deps: ReconciliationsDeps) {
  /** Encola una corrida nueva con la foto fija de imports y settings. */
  async function startRun(actor: Actor, periodId: string, picked?: { bank?: string[]; sales?: string[] }, requestId?: string) {
    const queue = deps.matchQueue;
    if (!queue) throw Errors.serviceUnavailable();
    const period = await periodsRepo.findById(actor.businessId, periodId);
    if (!period) throw Errors.notFound('Período no encontrado');
    if (period.status !== 'open') throw Errors.periodClosed();
    const businessId = new Types.ObjectId(actor.businessId);

    const imports = await importsRepo.listByPeriod(businessId, period._id);
    const byId = new Map(imports.map((i) => [i._id.toString(), i]));
    const pick = (source: 'bank' | 'sales', ids?: string[]): Types.ObjectId[] => {
      if (!ids) return imports.filter((i) => i.source === source && i.status === 'done').map((i) => i._id);
      return ids.map((id) => {
        const imp = byId.get(id);
        if (!imp) throw Errors.notFound(`Import ${id} no encontrado en el período`);
        if (imp.source !== source) throw Errors.validation([{ path: `${source}ImportIds`, message: `El import ${id} es de otro origen` }]);
        if (imp.status !== 'done') throw Errors.invalidState(`El import ${id} todavía no está procesado`);
        return imp._id;
      });
    };
    const bank = pick('bank', picked?.bank);
    const sales = pick('sales', picked?.sales);
    if (bank.length === 0 || sales.length === 0) {
      throw Errors.invalidState('Hace falta al menos un import de banco y uno de ventas procesados en el período');
    }

    const settingsSnapshot = await settingsRepo.getEngineSettings(businessId);
    const { rec, runNo } = await reconciliationsRepo.nextRun(businessId, period._id);
    const runId = new Types.ObjectId();
    const jobId = jobIds.match({ reconciliationId: rec._id.toString(), runId: runId.toString() });
    try {
      await reconciliationsRepo.createRun({
        _id: runId,
        businessId,
        reconciliationId: rec._id,
        periodId: period._id,
        runNo,
        status: 'queued',
        jobId,
        importIds: [...bank, ...sales],
        settingsSnapshot,
        seededFromRunId: rec.activeRunId ?? null,
        createdBy: new Types.ObjectId(actor.userId),
      } as Partial<RunDoc>);
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw Errors.conflict('Ya hay una conciliación en curso para este período');
      throw err;
    }
    try {
      await queue.add(
        'match',
        { reconciliationId: rec._id.toString(), runId: runId.toString(), ...(requestId ? { requestId } : {}) },
        { jobId },
      );
    } catch {
      await reconciliationsRepo.markFailed({ _id: runId, businessId }, 'No se pudo encolar la conciliación');
      throw Errors.serviceUnavailable();
    }
    return { reconciliationId: rec._id.toString(), runId: runId.toString(), jobId };
  }

  return {
    /** POST /reconciliations. */
    create(actor: Actor, body: CreateReconciliationBody, requestId?: string) {
      return startRun(actor, body.periodId, { bank: body.bankImportIds, sales: body.salesImportIds }, requestId);
    },

    /** POST /reconciliations/:id/rerun: corrida nueva con los imports `done` actuales; hereda decisiones. */
    async rerun(actor: Actor, id: string, requestId?: string) {
      const rec = await reconciliationsRepo.findById(actor.businessId, id);
      if (!rec) throw Errors.notFound('Conciliación no encontrada');
      return startRun(actor, rec.periodId.toString(), undefined, requestId);
    },

    /** GET /reconciliations/:id: corrida vigente (con su resumen) y la última corrida lanzada. */
    async get(actor: Actor, id: string) {
      const rec: ReconciliationDoc | null = await reconciliationsRepo.findById(actor.businessId, id);
      if (!rec) throw Errors.notFound('Conciliación no encontrada');
      const [active, latest] = await Promise.all([
        rec.activeRunId ? reconciliationsRepo.findRun(actor.businessId, rec.activeRunId.toString()) : Promise.resolve(null),
        reconciliationsRepo.latestRun(rec.businessId, rec._id),
      ]);
      return {
        id: rec._id.toString(),
        periodId: rec.periodId.toString(),
        activeRunId: rec.activeRunId?.toString() ?? null,
        stale: rec.stale ?? false,
        staleReason: rec.staleReason ?? null,
        activeRun: toPublicRun(active),
        latestRun: toPublicRun(latest),
        runTtlDays: RUN_TTL_MS / 86_400_000,
      };
    },
  };
}

export type ReconciliationsService = ReturnType<typeof createReconciliationsService>;
