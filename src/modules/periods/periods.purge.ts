import type { Types } from 'mongoose';
import type { Logger } from 'pino';
import { activityService } from '../activity/activity.service.js';
import { AlertModel } from '../alerts/alerts.model.js';
import { ImportModel } from '../imports/imports.model.js';
import { MatchModel } from '../matches/matches.model.js';
import { ReconciliationModel, RunModel } from '../reconciliations/reconciliations.model.js';
import { settingsRepo } from '../settings/settings.repo.js';
import { TransactionModel } from '../transactions/transactions.model.js';
import type { PeriodDoc } from './periods.model.js';
import { periodsRepo } from './periods.repo.js';

export interface PurgeResult {
  businesses: number;
  periodsPurged: number;
  skipped: number;
  counts: Record<'alerts' | 'matches' | 'runs' | 'reconciliations' | 'transactions' | 'imports', number>;
}

/** Resta `months` meses de calendario en UTC, ajustando el día al fin de mes si hace falta. */
export function subtractMonthsUtc(from: Date, months: number): Date {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * Purga por retención (02 §5.1): borra por negocio los períodos `closed` con `closedAt` anterior a
 * `retention.months`. El fence `closed→purging` (condicionado a la versión) impide que reopen/close
 * compitan; si el proceso se corta, el período sigue en `purging` y la siguiente corrida lo termina.
 * El período se borra al final. Las copias arrastradas al siguiente período son documentos
 * independientes: no se tocan.
 *
 * TODO(F5): exportar los datos del período antes de borrarlos cuando exista el módulo de export.
 */
export async function purgeRetention(log?: Pick<Logger, 'info' | 'warn'>, now = new Date()): Promise<PurgeResult> {
  const res: PurgeResult = {
    businesses: 0,
    periodsPurged: 0,
    skipped: 0,
    counts: { alerts: 0, matches: 0, runs: 0, reconciliations: 0, transactions: 0, imports: 0 },
  };
  for (const businessId of await periodsRepo.purgeBusinessIds()) {
    res.businesses++;
    const months = await settingsRepo.getRetentionMonths(businessId);
    const cutoff = subtractMonthsUtc(now, months);
    for (const period of await periodsRepo.findPurgeCandidates(businessId, cutoff)) {
      if (!(await periodsRepo.fencePurge(period))) {
        res.skipped++; // cambió (p. ej. reapertura) entre la lectura y el fence
        continue;
      }
      const c = await purgePeriodData(period);
      for (const k of Object.keys(c) as (keyof PurgeResult['counts'])[]) res.counts[k] += c[k];
      await periodsRepo.deleteById(period._id);
      res.periodsPurged++;
      const detail = `${period.key}: alertas ${c.alerts}, matches ${c.matches}, corridas ${c.runs}, conciliaciones ${c.reconciliations}, transacciones ${c.transactions}, imports ${c.imports}`;
      await activityService.record({
        businessId: businessId.toString(),
        // Tarea de sistema: se atribuye a quien cerró el período (o al negocio si no consta).
        userId: (period.closedBy ?? businessId).toString(),
        action: 'period.purge',
        entityType: 'period',
        entityId: period._id.toString(),
        reason: `Retención ${months} meses; ${detail}`.slice(0, 500),
      });
      log?.info({ businessId: businessId.toString(), periodId: period._id.toString(), key: period.key, ...c }, 'período purgado');
    }
  }
  return res;
}

async function purgePeriodData(p: Pick<PeriodDoc, '_id' | 'businessId'>): Promise<PurgeResult['counts']> {
  const f = { businessId: p.businessId, periodId: p._id as Types.ObjectId };
  const del = async (m: { deleteMany(f: object): { exec(): Promise<{ deletedCount: number }> } }) => (await m.deleteMany(f).exec()).deletedCount;
  // Orden de 02 §5.1; cada paso es idempotente.
  const alerts = await del(AlertModel);
  const matches = await del(MatchModel);
  const runs = await del(RunModel);
  const reconciliations = await del(ReconciliationModel);
  const transactions = await del(TransactionModel);
  const imports = await del(ImportModel);
  return { alerts, matches, runs, reconciliations, transactions, imports };
}
