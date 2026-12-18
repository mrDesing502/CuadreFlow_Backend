import type { Queue } from 'bullmq';
import { Errors } from '../../lib/http/errors.js';
import { decodeCursor, encodeCursor } from '../../lib/http/cursor.js';
import { activityService } from '../activity/activity.service.js';
import { jobIds } from '../../lib/queue/queues.js';
import { reconciliationsRepo } from '../reconciliations/reconciliations.repo.js';
import { RunModel } from '../reconciliations/reconciliations.model.js';
import { reopenPeriod } from './periods.reopen.js';
import { periodCounters } from './periods.counters.js';
import type { PeriodDoc } from './periods.model.js';
import { periodsRepo } from './periods.repo.js';
import { cursorSchema, type ClosePeriodBody, type CreatePeriodBody, type ListPeriodsQuery, type ReopenPeriodBody } from './periods.schemas.js';

type Carry = { importIds?: unknown[]; count?: number; toPeriodId?: unknown; fromPeriodId?: unknown };
const carry = (c: Carry, peer: 'toPeriodId' | 'fromPeriodId') => ({
  [peer]: String(c[peer]),
  importIds: (c.importIds ?? []).map(String),
  count: c.count ?? 0,
});

export function toPublicPeriod(p: PeriodDoc) {
  return {
    id: p._id.toString(),
    key: p.key,
    startsAt: p.startsAt,
    endsAt: p.endsAt,
    status: p.status,
    version: p.version,
    ...(p.closedAt ? { closedAt: p.closedAt } : {}),
    ...(p.reopenedAt ? { reopenedAt: p.reopenedAt, reopenReason: p.reopenReason ?? null } : {}),
    ...(p.carryover ? { carryover: carry(p.carryover as Carry, 'toPeriodId') } : {}),
    ...(p.carriedIn ? { carriedIn: carry(p.carriedIn as Carry, 'fromPeriodId') } : {}),
  };
}

export const periodsService = {
  async list(businessId: string, query: ListPeriodsQuery) {
    const before = query.cursor ? decodeCursor(query.cursor, cursorSchema).k : undefined;
    const rows = await periodsRepo.list(businessId, {
      ...(query.status ? { status: query.status } : {}),
      ...(before ? { before } : {}),
      limit: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toPublicPeriod),
      nextCursor: rows.length > query.limit && last ? encodeCursor({ k: last.key }) : null,
    };
  },

  async create(actor: { businessId: string; userId: string; requestId?: string }, body: CreatePeriodBody) {
    const { doc, created } = await periodsRepo.createIfAbsent(actor.businessId, body.key);
    if (!created) throw Errors.conflict('El período ya existe');
    await activityService.record({
      businessId: actor.businessId,
      userId: actor.userId,
      action: 'period.create',
      entityType: 'period',
      entityId: doc._id.toString(),
      ...(actor.requestId ? { requestId: actor.requestId } : {}),
    });
    return toPublicPeriod(doc);
  },

  async get(businessId: string, id: string) {
    const p = await periodsRepo.findById(businessId, id);
    if (!p) throw Errors.notFound('Período no encontrado');
    return { ...toPublicPeriod(p), counters: await periodCounters(businessId, p._id) };
  },
};

export interface PeriodsCloseDeps {
  maintenanceQueue?: Pick<Queue, 'add'>;
}

/** POST /periods/:id/close (02 §4.3): valida, hace el fence open→closing y encola el cierre. */
export function createPeriodsCloseService(deps: PeriodsCloseDeps) {
  return {
    /** POST /periods/:id/reopen (02 §4.3): ver `periods.reopen.ts`. */
    async reopen(actor: { businessId: string; userId: string; requestId?: string }, id: string, body: ReopenPeriodBody) {
      const period = await reopenPeriod(actor, id, body);
      await activityService.record({
        businessId: actor.businessId,
        userId: actor.userId,
        action: 'period.reopen',
        entityType: 'period',
        entityId: id,
        reason: body.reason,
        ...(actor.requestId ? { requestId: actor.requestId } : {}),
      });
      return toPublicPeriod(period);
    },

    async close(actor: { businessId: string; userId: string; requestId?: string }, id: string, body: ClosePeriodBody) {
      const queue = deps.maintenanceQueue;
      if (!queue) throw Errors.serviceUnavailable();
      const period = await periodsRepo.findById(actor.businessId, id);
      if (!period) throw Errors.notFound('Período no encontrado');
      if (period.status !== 'open') throw Errors.periodClosed();

      const rec = await reconciliationsRepo.findByPeriod(period.businessId, period._id);
      const active = rec?.activeRunId ? await RunModel.findOne({ _id: rec.activeRunId, businessId: period.businessId }).lean().exec() : null;
      if (active?.status !== 'done') throw Errors.invalidState('El período no tiene una conciliación terminada');
      if (await reconciliationsRepo.hasRunInProgress(period.businessId, period._id)) {
        throw Errors.invalidState('Hay una conciliación en curso; espera a que termine');
      }

      const fenced = await periodsRepo.fenceClose(actor.businessId, id, body.version, actor.userId);
      if (!fenced) throw Errors.conflict('El período cambió; recarga e inténtalo de nuevo');

      const jobId = jobIds.closePeriod(fenced._id.toString(), fenced.version);
      // Si el encolado falla, el período queda `closing` y el barrido horario reencola el cierre.
      await queue
        .add('close', { task: 'closePeriod', periodId: fenced._id.toString(), ...(actor.requestId ? { requestId: actor.requestId } : {}) }, { jobId })
        .catch(() => undefined);
      await activityService.record({
        businessId: actor.businessId,
        userId: actor.userId,
        action: 'period.close',
        entityType: 'period',
        entityId: fenced._id.toString(),
        ...(actor.requestId ? { requestId: actor.requestId } : {}),
      });
      return { period: toPublicPeriod(fenced), jobId };
    },
  };
}
export type PeriodsCloseService = ReturnType<typeof createPeriodsCloseService>;
