import mongoose, { Types, type ClientSession } from 'mongoose';
import { matchKey } from '../../engine/context.js';
import { fuzzyRef, TOKEN_MATCH_MIN } from '../../engine/text/similarity.js';
import { Errors } from '../../lib/http/errors.js';
import { pairKeyOf } from '../../workers/match/write.js';
import { activityService } from '../activity/activity.service.js';
import { releaseAlerts } from '../alerts/alerts.release.js';
import { alertsRepo } from '../alerts/alerts.repo.js';
import { learn, unlearn } from '../aliases/aliases.service.js';
import { PeriodModel } from '../periods/periods.model.js';
import { ReconciliationModel, RunModel } from '../reconciliations/reconciliations.model.js';
import { TransactionModel, type TransactionDoc } from '../transactions/transactions.model.js';
import { MatchModel, type MatchDoc } from './matches.model.js';
import type { ManualMatchBody, PatchMatchBody } from './matches.schemas.js';
import { toListItem } from './matches.service.js';

export interface ReviewActor {
  userId: string;
  businessId: string;
  requestId?: string;
}

type TxLite = Pick<TransactionDoc, '_id' | 'source' | 'day' | 'amountCents' | 'currency' | 'refRaw' | 'refSig' | 'refNums'>;

const oid = (s: string) => new Types.ObjectId(s);
const isDupKey = (err: unknown) => (err as { code?: number }).code === 11000;
const ALIAS_AFFINITY = TOKEN_MATCH_MIN; // 03 §4.3: se aprende si fuzzyRef < 0.85

interface Scope {
  rec: { _id: Types.ObjectId; periodId: Types.ObjectId };
  runId: Types.ObjectId;
  importIds: Types.ObjectId[];
}

/** Conciliación del negocio con corrida activa; si no, 404. */
async function scopeOfReconciliation(businessId: string, reconciliationId: string): Promise<Scope> {
  const rec = await ReconciliationModel.findOne({ _id: reconciliationId, businessId: oid(businessId) }).lean().exec();
  if (!rec) throw Errors.notFound('Conciliación no encontrada');
  if (!rec.activeRunId) throw Errors.invalidState('La conciliación no tiene una corrida activa');
  const run = await RunModel.findOne({ _id: rec.activeRunId, businessId: oid(businessId) }).lean().exec();
  if (!run) throw Errors.notFound('Conciliación no encontrada');
  return { rec, runId: run._id, importIds: run.importIds };
}

/**
 * "Tocar al padre" (02 §4.2): incrementa `writeSeq` del período solo si sigue `open`; así la
 * revisión queda serializada con el cierre.
 */
async function touchPeriod(businessId: string, periodId: Types.ObjectId, session: ClientSession) {
  const r = await PeriodModel.updateOne(
    { _id: periodId, businessId: oid(businessId), status: 'open' },
    { $inc: { writeSeq: 1 } },
    { session },
  ).exec();
  if (r.matchedCount === 0) throw Errors.periodClosed();
}

function assertShape(bank: string[], sales: string[]) {
  const dup = new Set(bank).size !== bank.length || new Set(sales).size !== sales.length;
  if (dup) throw Errors.validation([{ path: 'bankTxIds', message: 'Hay transacciones repetidas' }]);
  if (bank.length > 1 && sales.length > 1) {
    throw Errors.validation([{ path: 'bankTxIds', message: 'Solo se admiten parejas 1:1, 1:N o N:1' }]);
  }
}

/** Transacciones del negocio/período, de los imports de la corrida, del lado correcto y misma moneda. */
async function loadTxs(businessId: string, scope: Scope, periodId: Types.ObjectId, bank: string[], sales: string[], session: ClientSession) {
  const ids = [...bank, ...sales].map(oid);
  const docs = await TransactionModel.find({
    businessId: oid(businessId),
    periodId,
    _id: mongoose.trusted({ $in: ids }),
    importId: mongoose.trusted({ $in: scope.importIds }),
  })
    .select('source day amountCents currency refRaw refSig refNums')
    .session(session)
    .lean<TxLite[]>()
    .exec();
  const byId = new Map(docs.map((d) => [d._id.toString(), d]));
  const pick = (list: string[], source: 'bank' | 'sales') => {
    const out = list.map((id) => byId.get(id));
    if (out.some((t) => !t)) throw Errors.notFound('Transacción no encontrada');
    const txs = out as TxLite[];
    if (txs.some((t) => t.source !== source)) {
      throw Errors.validation([{ path: source === 'bank' ? 'bankTxIds' : 'salesTxIds', message: 'La transacción es del lado equivocado' }]);
    }
    return txs;
  };
  const b = pick(bank, 'bank');
  const s = pick(sales, 'sales');
  if (new Set([...b, ...s].map((t) => t.currency)).size > 1) {
    throw Errors.validation([{ path: 'bankTxIds', message: 'Las transacciones tienen monedas distintas' }]);
  }
  return { bank: b, sales: s };
}

/** Alguna de las transacciones está en otro match activo de la corrida → 409 INVALID_STATE. */
async function assertFree(businessId: string, runId: Types.ObjectId, bank: string[], sales: string[], session: ClientSession) {
  const busy = await MatchModel.exists({
    businessId: oid(businessId),
    runId,
    active: true,
    $or: [
      { bankTxIds: mongoose.trusted({ $in: bank.map(oid) }) },
      { salesTxIds: mongoose.trusted({ $in: sales.map(oid) }) },
    ],
  })
    .session(session)
    .exec();
  if (busy) throw Errors.invalidState('Una de las transacciones ya está en otro match activo');
}

/**
 * Campos de un match manual. Mismo cálculo que `buildMatch` del motor (kind, dayMin, dayDiff,
 * diffCents = banco − esperado) y mismo `pairKey` (`pairKeyOf(matchKey(...))`). Sin comisión:
 * `expectedCents` = suma de ventas.
 */
function manualFields(bank: TxLite[], sales: TxLite[], note: string | undefined, replaces?: Types.ObjectId) {
  const bankIds = bank.map((t) => t._id.toString());
  const salesIds = sales.map((t) => t._id.toString());
  const bankAmount = bank.reduce((t, x) => t + x.amountCents, 0);
  const salesAmount = sales.reduce((t, x) => t + x.amountCents, 0);
  const days = [...bank, ...sales].map((x) => x.day);
  const label = (t?: TxLite) => (t?.refRaw ?? '').slice(0, 120);
  return {
    pairKey: pairKeyOf({ key: matchKey(bankIds, salesIds) }),
    kind: (bank.length === 1 ? (sales.length === 1 ? '1:1' : '1:N') : 'N:1') as MatchDoc['kind'],
    pass: 'manual' as const,
    status: 'confirmed' as const,
    score: 100,
    breakdown: { manual: true, ...(note ? { note } : {}), ...(replaces ? { replaces: replaces.toString() } : {}) },
    bankTxIds: bank.map((t) => t._id),
    salesTxIds: sales.map((t) => t._id),
    bankAmountCents: bankAmount,
    salesAmountCents: salesAmount,
    expectedCents: salesAmount,
    diffCents: bankAmount - salesAmount,
    currency: bank[0]?.currency ?? sales[0]?.currency ?? '',
    dayMin: Math.min(...days),
    dayDiff: Math.max(...bank.map((x) => x.day)) - Math.min(...sales.map((x) => x.day)),
    refBank: label(bank[0]),
    refSales: label(sales[0]),
    interchangeable: false,
    alternatives: 0,
    active: true,
    reviewedAt: new Date(),
  };
}

/**
 * Inserta el match manual. Si ya existe uno con el mismo `pairKey` en la corrida (único por
 * corrida) y está rechazado, se reactiva en lugar de duplicar.
 */
async function upsertManual(scope: Scope, businessId: string, periodId: Types.ObjectId, fields: ReturnType<typeof manualFields>, session: ClientSession): Promise<MatchDoc> {
  const base = { businessId: oid(businessId), reconciliationId: scope.rec._id, runId: scope.runId, periodId };
  const prev = await MatchModel.findOne({ ...base, pairKey: fields.pairKey }).session(session).lean<MatchDoc>().exec();
  if (prev) {
    if (prev.active) throw Errors.invalidState('Ya existe un match activo con esas transacciones');
    const upd = await MatchModel.findOneAndUpdate(
      { _id: prev._id, ...base, version: prev.version },
      { $set: fields, $inc: { version: 1 } },
      { session, returnDocument: 'after' },
    )
      .lean<MatchDoc>()
      .exec();
    if (!upd) throw Errors.conflict('El match cambió, recarga e intenta de nuevo');
    return upd;
  }
  const [doc] = await MatchModel.create([{ ...base, ...fields, version: 0 }], { session });
  if (!doc) throw new Error('no se pudo crear el match');
  return doc.toObject() as MatchDoc;
}

/** ¿Merece aprender un alias? 1:1, ambos con `refSig`, sin número compartido y texto poco parecido. */
function aliasPair(match: Pick<MatchDoc, 'kind' | 'breakdown'> | { kind: string; breakdown?: unknown }, bank: TxLite[], sales: TxLite[], useBreakdown: boolean) {
  if (bank.length !== 1 || sales.length !== 1) return null;
  const b = bank[0] as TxLite;
  const s = sales[0] as TxLite;
  if (!b.refSig || !s.refSig) return null;
  const refS = (match.breakdown as { reference?: { s?: unknown } } | undefined)?.reference?.s;
  if (useBreakdown && typeof refS === 'number') {
    return refS < ALIAS_AFFINITY ? { bankSig: b.refSig, salesSig: s.refSig } : null;
  }
  if ((b.refNums ?? []).some((n) => (s.refNums ?? []).includes(n))) return null;
  const sim = fuzzyRef(b.refSig, b.refSig.split(' '), s.refSig, s.refSig.split(' '));
  return sim < ALIAS_AFFINITY ? { bankSig: b.refSig, salesSig: s.refSig } : null;
}

const usedAlias = (m: Pick<MatchDoc, 'breakdown'>) =>
  String((m.breakdown as { reference?: { detail?: unknown } } | undefined)?.reference?.detail ?? '').startsWith('Alias aprendido');

async function txsOf(businessId: string, m: Pick<MatchDoc, 'bankTxIds' | 'salesTxIds'>, session: ClientSession) {
  const docs = await TransactionModel.find({ businessId: oid(businessId), _id: mongoose.trusted({ $in: [...m.bankTxIds, ...m.salesTxIds] }) })
    .select('source day amountCents currency refRaw refSig refNums')
    .session(session)
    .lean<TxLite[]>()
    .exec();
  return { bank: docs.filter((d) => d.source === 'bank'), sales: docs.filter((d) => d.source === 'sales') };
}

/** Lee el match dentro de la transacción y valida corrida activa, versión y estado. */
async function loadForReview(businessId: string, matchId: string, version: number, allowed: readonly string[], session: ClientSession) {
  const m = await MatchModel.findOne({ _id: matchId, businessId: oid(businessId) }).session(session).lean<MatchDoc>().exec();
  const rec = m ? await ReconciliationModel.findOne({ _id: m.reconciliationId, businessId: oid(businessId) }).session(session).lean().exec() : null;
  if (!m || !rec?.activeRunId || !rec.activeRunId.equals(m.runId)) throw Errors.notFound('Match no encontrado');
  if (m.version !== version) throw Errors.conflict('El match cambió, recarga e intenta de nuevo');
  if (!allowed.includes(m.status)) throw Errors.invalidState(`No se puede aplicar la acción a un match ${m.status}`);
  return m;
}

async function closeMatch(businessId: string, m: MatchDoc, status: 'confirmed' | 'rejected', session: ClientSession): Promise<MatchDoc> {
  const upd = await MatchModel.findOneAndUpdate(
    { _id: m._id, businessId: oid(businessId), version: m.version },
    { $set: { status, reviewedAt: new Date(), ...(status === 'rejected' ? { active: false } : {}) }, $inc: { version: 1 } },
    { session, returnDocument: 'after' },
  )
    .lean<MatchDoc>()
    .exec();
  if (!upd) throw Errors.conflict('El match cambió, recarga e intenta de nuevo');
  return upd;
}

async function inTxn<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let out: T | undefined;
    await session.withTransaction(async () => {
      out = await fn(session);
    });
    return out as T;
  } catch (err) {
    // Los índices únicos parciales son la red de seguridad ante dos revisiones simultáneas.
    if (isDupKey(err)) throw Errors.invalidState('Una de las transacciones ya está en otro match activo');
    throw err;
  } finally {
    await session.endSession();
  }
}

const txIdsOf = (m: Pick<MatchDoc, 'bankTxIds' | 'salesTxIds'>) => [...m.bankTxIds, ...m.salesTxIds];

const view = (m: MatchDoc, extra: Record<string, unknown> = {}) => ({ ...toListItem(m), reviewedAt: m.reviewedAt ?? null, ...extra });

export const matchesReviewService = {
  /**
   * PATCH /matches/:id. `activity` se registra tras el commit (el repo de actividad no usa la
   * sesión): si la transacción aborta no queda rastro de algo que no ocurrió.
   */
  async patch(actor: ReviewActor, matchId: string, body: PatchMatchBody) {
    const { businessId } = actor;
    const rec = (action: 'match.confirm' | 'match.reject' | 'match.rematch', entityId: string, reason?: string) =>
      activityService.record({ businessId, userId: actor.userId, action, entityType: 'match', entityId, ...(reason ? { reason } : {}), ...(actor.requestId ? { requestId: actor.requestId } : {}) });

    if (body.action === 'confirm') {
      const out = await inTxn(async (session) => {
        const m = await loadForReview(businessId, matchId, body.version, ['auto', 'suggested'], session);
        await touchPeriod(businessId, m.periodId, session);
        const upd = await closeMatch(businessId, m, 'confirmed', session);
        const txs = await txsOf(businessId, m, session);
        const pair = aliasPair(m, txs.bank, txs.sales, true);
        if (pair) await learn({ businessId, ...pair, matchId: m._id, session });
        return view(upd, { aliasLearned: Boolean(pair) });
      });
      await rec('match.confirm', matchId);
      return out;
    }

    if (body.action === 'reject') {
      const out = await inTxn(async (session) => {
        const m = await loadForReview(businessId, matchId, body.version, ['auto', 'suggested', 'confirmed'], session);
        await touchPeriod(businessId, m.periodId, session);
        const upd = await closeMatch(businessId, m, 'rejected', session);
        await releaseAlerts(m, session);
        if (usedAlias(m)) {
          const txs = await txsOf(businessId, m, session);
          const b = txs.bank[0];
          const s = txs.sales[0];
          if (b?.refSig && s?.refSig) await unlearn({ businessId, bankSig: b.refSig, salesSig: s.refSig, session });
        }
        return view(upd);
      });
      await rec('match.reject', matchId, body.reason);
      return out;
    }

    // rematch: rechaza el actual y crea uno manual confirmado con las transacciones indicadas.
    assertShape(body.bankTxIds, body.salesTxIds);
    const out = await inTxn(async (session) => {
      const m = await loadForReview(businessId, matchId, body.version, ['auto', 'suggested', 'confirmed'], session);
      const scope = await scopeOfReconciliation(businessId, m.reconciliationId.toString());
      await touchPeriod(businessId, m.periodId, session);
      const txs = await loadTxs(businessId, scope, m.periodId, body.bankTxIds, body.salesTxIds, session);
      const fields = manualFields(txs.bank, txs.sales, undefined, m._id);
      if (Buffer.from(fields.pairKey).equals(Buffer.from(m.pairKey))) {
        throw Errors.validation([{ path: 'bankTxIds', message: 'Las transacciones son las mismas del match actual' }]);
      }
      await closeMatch(businessId, m, 'rejected', session);
      // Primero vuelven las alertas del match viejo y luego se resuelven las del nuevo.
      await releaseAlerts(m, session);
      await assertFree(businessId, m.runId, body.bankTxIds, body.salesTxIds, session);
      const created = await upsertManual(scope, businessId, m.periodId, fields, session);
      await alertsRepo.resolveForTxs(businessId, m.runId, txIdsOf(created), session);
      const pair = aliasPair({ kind: created.kind }, txs.bank, txs.sales, false);
      if (pair) await learn({ businessId, ...pair, matchId: created._id, session });
      return view(created, { aliasLearned: Boolean(pair), replacedMatchId: matchId });
    });
    await rec('match.rematch', out.id, `reemplaza ${matchId}`);
    return out;
  },

  /** POST /reconciliations/:id/matches: pareja manual de pendientes en la corrida activa. */
  async createManual(actor: ReviewActor, reconciliationId: string, body: ManualMatchBody) {
    const { businessId } = actor;
    assertShape(body.bankTxIds, body.salesTxIds);
    const scope = await scopeOfReconciliation(businessId, reconciliationId);
    const out = await inTxn(async (session) => {
      await touchPeriod(businessId, scope.rec.periodId, session);
      const txs = await loadTxs(businessId, scope, scope.rec.periodId, body.bankTxIds, body.salesTxIds, session);
      await assertFree(businessId, scope.runId, body.bankTxIds, body.salesTxIds, session);
      const created = await upsertManual(scope, businessId, scope.rec.periodId, manualFields(txs.bank, txs.sales, body.note), session);
      await alertsRepo.resolveForTxs(businessId, scope.runId, txIdsOf(created), session);
      const pair = aliasPair({ kind: created.kind }, txs.bank, txs.sales, false);
      if (pair) await learn({ businessId, ...pair, matchId: created._id, session });
      return view(created, { aliasLearned: Boolean(pair) });
    });
    await activityService.record({
      businessId,
      userId: actor.userId,
      action: 'match.manual',
      entityType: 'match',
      entityId: out.id,
      ...(body.note ? { reason: body.note } : {}),
      ...(actor.requestId ? { requestId: actor.requestId } : {}),
    });
    return out;
  },
};
