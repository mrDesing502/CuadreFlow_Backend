import { Types } from 'mongoose';
import type { EngineAlert, EngineMatch } from '../../engine/index.js';
import { hash16 } from '../../lib/normalize/hash.js';
import { AlertModel } from '../../modules/alerts/alerts.model.js';
import { MatchModel } from '../../modules/matches/matches.model.js';
import type { RunDoc } from '../../modules/reconciliations/reconciliations.model.js';

/** Lotes de 1000 operaciones, `ordered:false` (02 §3.2). */
export const WRITE_CHUNK = 1000;

export const pairKeyOf = (m: Pick<EngineMatch, 'key'>) => hash16('pair', m.key);
export const alertKeyOf = (a: Pick<EngineAlert, 'type' | 'txIds'>) => hash16('alert', a.type, [...a.txIds].sort().join(','));

const oid = (id: string) => new Types.ObjectId(id);

export interface RunBase {
  businessId: Types.ObjectId;
  reconciliationId: Types.ObjectId;
  runId: Types.ObjectId;
  periodId: Types.ObjectId;
}

/** Documento de `alerts` para una alerta del motor. */
export function alertDocOf(base: RunBase, a: EngineAlert, status: 'open' | 'dismissed'): Record<string, unknown> {
  return {
    ...base,
    alertKey: alertKeyOf(a),
    type: a.type,
    severity: a.severity,
    severityRank: a.severityRank,
    amountCents: a.amountCents,
    currency: a.currency,
    txIds: a.txIds.map(oid),
    day: a.day,
    reason: a.reason,
    status,
    version: 0,
    ...(a.carried ? { carried: true } : {}),
  };
}

/**
 * Escribe el resultado de una etapa con `bulkWrite` (insertOne en lotes de 1000). Las alertas que
 * acompañan a un match (P4) reciben su `matchId`; las descartadas en la corrida anterior heredan
 * `dismissed` por `alertKey`.
 */
export async function writeStage(
  run: Pick<RunDoc, '_id' | 'businessId' | 'reconciliationId' | 'periodId'>,
  matches: readonly EngineMatch[],
  alerts: readonly EngineAlert[],
  ctx: { labels: ReadonlyMap<string, string>; dismissedAlertKeys: ReadonlySet<string> },
): Promise<{ matches: number; alerts: number }> {
  const base = { businessId: run.businessId, reconciliationId: run.reconciliationId, runId: run._id, periodId: run.periodId };
  const idByKey = new Map<string, Types.ObjectId>();
  const matchDocs = matches.map((m) => {
    const _id = new Types.ObjectId();
    idByKey.set(m.key, _id);
    const doc: Record<string, unknown> = {
      _id,
      ...base,
      pairKey: pairKeyOf(m),
      kind: m.kind,
      pass: m.pass,
      status: m.status,
      score: m.score,
      breakdown: m.breakdown,
      bankTxIds: m.bankIds.map(oid),
      salesTxIds: m.salesIds.map(oid),
      bankAmountCents: m.bankAmountCents,
      salesAmountCents: m.salesAmountCents,
      expectedCents: m.expectedCents,
      diffCents: m.diffCents,
      currency: m.currency,
      dayMin: m.dayMin,
      dayDiff: m.dayDiff,
      refBank: ctx.labels.get(m.bankIds[0] ?? '') ?? '',
      refSales: ctx.labels.get(m.salesIds[0] ?? '') ?? '',
      interchangeable: m.interchangeable,
      alternatives: m.alternatives,
      active: true,
      version: 0,
    };
    if (m.inheritedFrom) doc.inheritedFrom = oid(m.inheritedFrom);
    return doc;
  });
  const alertDocs = alerts.map((a) => {
    const alertKey = alertKeyOf(a);
    const doc = alertDocOf(base, a, ctx.dismissedAlertKeys.has(alertKey.toString('hex')) ? 'dismissed' : 'open');
    const mId = a.matchKey ? idByKey.get(a.matchKey) : undefined;
    if (mId) doc.matchId = mId;
    return doc;
  });
  for (let i = 0; i < matchDocs.length; i += WRITE_CHUNK) {
    await MatchModel.bulkWrite(
      matchDocs.slice(i, i + WRITE_CHUNK).map((document) => ({ insertOne: { document } })),
      { ordered: false },
    );
  }
  for (let i = 0; i < alertDocs.length; i += WRITE_CHUNK) {
    await AlertModel.bulkWrite(
      alertDocs.slice(i, i + WRITE_CHUNK).map((document) => ({ insertOne: { document } })),
      { ordered: false },
    );
  }
  return { matches: matchDocs.length, alerts: alertDocs.length };
}
