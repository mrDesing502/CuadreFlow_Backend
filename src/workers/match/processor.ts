import { UnrecoverableError, type Job, type Processor } from 'bullmq';
import type { Logger } from 'pino';
import { runEngine, type EngineStats } from '../../engine/index.js';
import type { EngineSettings } from '../../engine/settings.js';
import { periodDayRange } from '../../lib/normalize/dates.js';
import { jobPayloadSchemas } from '../../lib/queue/queues.js';
import { periodsRepo } from '../../modules/periods/periods.repo.js';
import type { RunDoc } from '../../modules/reconciliations/reconciliations.model.js';
import { reconciliationsRepo } from '../../modules/reconciliations/reconciliations.repo.js';
import { engineSettingsSchema } from '../../modules/settings/settings.schemas.js';
import { loadAliases, loadInherited, loadTransactions } from './load.js';
import { writeStage } from './write.js';

export interface MatchDeps {
  log: Logger;
}

export interface MatchRunStats extends EngineStats {
  matches: number;
  alerts: number;
  /** Auto-conciliación sobre los matches, en puntos básicos. */
  autoMatchBps: number;
  durationMs: number;
  phasesMs: Record<string, number>;
  peakRssMb: number;
}

class RssSampler {
  peak = process.memoryUsage.rss();
  private timer = setInterval(() => this.sample(), 250);
  constructor() {
    this.timer.unref();
  }
  sample() {
    const r = process.memoryUsage.rss();
    if (r > this.peak) this.peak = r;
  }
  stop(): number {
    clearInterval(this.timer);
    this.sample();
    return Math.round(this.peak / 1024 / 1024);
  }
}

/** Cede el event loop: BullMQ renueva el lock del job entre etapas (01 §2.3). */
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Núcleo del job `match`: carga la proyección de transacciones, corre el motor puro etapa por
 * etapa escribiendo cada una con `bulkWrite`, y publica la corrida. Idempotente: al empezar borra
 * lo que un intento anterior de la MISMA corrida dejó a medias; el motor es determinista.
 */
export async function runMatch(run: RunDoc, job?: Pick<Job, 'updateProgress'>): Promise<MatchRunStats> {
  const t0 = performance.now();
  const rss = new RssSampler();
  const phasesMs: Record<string, number> = {};
  const mark = (name: string, since: number) => {
    phasesMs[name] = Math.round(performance.now() - since);
    return performance.now();
  };
  try {
    const parsed = engineSettingsSchema.safeParse(run.settingsSnapshot);
    if (!parsed.success) throw new UnrecoverableError('La configuración guardada de la corrida no es válida');
    const settings = parsed.data as EngineSettings;
    const period = await periodsRepo.findByIdUnscoped(run.periodId);
    if (!period) throw new UnrecoverableError('El período de la conciliación no existe');

    let t = performance.now();
    await reconciliationsRepo.clearRunChildren(run.businessId, run._id);
    const [txs, aliases, inherited] = await Promise.all([
      loadTransactions(run.businessId, run.importIds),
      loadAliases(run.businessId),
      loadInherited(run.businessId, run.seededFromRunId),
    ]);
    t = mark('load', t);
    const total = txs.bank.length + txs.sales.length;
    await job?.updateProgress({ phase: 'loaded', processed: 0, total });

    const it = runEngine({
      bank: txs.bank,
      sales: txs.sales,
      settings,
      period: periodDayRange(period.key),
      aliases,
      decisions: inherited.decisions,
    });
    let written = { matches: 0, alerts: 0 };
    let processed = 0;
    let engineStats: EngineStats | null = null;
    for (;;) {
      const tEngine = performance.now();
      const step = it.next();
      phasesMs.engine = (phasesMs.engine ?? 0) + Math.round(performance.now() - tEngine);
      if (step.done) {
        engineStats = step.value;
        break;
      }
      const { stage, matches, alerts } = step.value;
      const tWrite = performance.now();
      const w = await writeStage(run, matches, alerts, { labels: txs.labels, dismissedAlertKeys: inherited.dismissedAlertKeys });
      phasesMs.write = (phasesMs.write ?? 0) + Math.round(performance.now() - tWrite);
      written = { matches: written.matches + w.matches, alerts: written.alerts + w.alerts };
      processed += matches.reduce((x, m) => x + m.bankIds.length + m.salesIds.length, 0);
      await job?.updateProgress({ phase: stage, processed, total });
      await yieldLoop();
    }
    t = performance.now();
    const totalMatches = engineStats.autoMatches + engineStats.suggestedMatches + engineStats.matchedByPass.manual;
    const stats: MatchRunStats = {
      ...engineStats,
      matches: written.matches,
      alerts: written.alerts,
      autoMatchBps: totalMatches ? Math.round((engineStats.autoMatches / totalMatches) * 10_000) : 0,
      durationMs: 0,
      phasesMs,
      peakRssMb: 0,
    };
    stats.peakRssMb = rss.stop();
    stats.durationMs = Math.round(performance.now() - t0);
    await reconciliationsRepo.publish(run, stats as unknown as Record<string, unknown>);
    mark('publish', t);
    stats.durationMs = Math.round(performance.now() - t0);
    return stats;
  } finally {
    rss.stop();
  }
}

/** Procesador BullMQ de la cola `match` (payload solo con IDs; 01 §2.1). */
export function createMatchProcessor(deps: MatchDeps): Processor {
  return async (job: Job) => {
    const parsed = jobPayloadSchemas.match.safeParse(job.data);
    if (!parsed.success) throw new UnrecoverableError('payload inválido');
    const { reconciliationId, runId } = parsed.data;
    const run = await reconciliationsRepo.findRunUnscoped(runId);
    if (!run || run.reconciliationId.toString() !== reconciliationId) throw new UnrecoverableError('corrida no encontrada');
    const log = deps.log.child({ jobId: job.id, runId, businessId: run.businessId.toString() });
    if (run.status !== 'queued' && run.status !== 'running') {
      log.info({ status: run.status }, 'corrida ya terminada: nada que hacer');
      return { runId, status: 'skipped' };
    }
    if (!(await reconciliationsRepo.markRunning(run._id))) return { runId, status: 'skipped' };
    try {
      const stats = await runMatch({ ...run, status: 'running' }, job);
      log.info({ durationMs: stats.durationMs, matches: stats.matches, alerts: stats.alerts, peakRssMb: stats.peakRssMb }, 'conciliación terminada');
      return { runId, status: 'done', matches: stats.matches, alerts: stats.alerts };
    } catch (err) {
      const attempts = job.opts.attempts ?? 1;
      const last = err instanceof UnrecoverableError || job.attemptsMade + 1 >= attempts;
      log.warn({ err: err instanceof Error ? err.message : String(err), last }, 'conciliación fallida');
      if (last) {
        const reason = err instanceof UnrecoverableError ? err.message : 'Error al conciliar; intenta de nuevo';
        await reconciliationsRepo.markFailed(run, reason);
      }
      throw err;
    }
  };
}
