import mongoose, { Types } from 'mongoose';
import type { Logger } from 'pino';
import { hash16 } from '../../lib/normalize/hash.js';
import { toBuffer } from '../../lib/db/mongo.js';
import { AlertModel } from '../alerts/alerts.model.js';
import { ImportModel } from '../imports/imports.model.js';
import { reconciliationsRepo } from '../reconciliations/reconciliations.repo.js';
import { TransactionModel, type TransactionDoc } from '../transactions/transactions.model.js';
import { transactionsRepo, type NewTransaction } from '../transactions/transactions.repo.js';
import type { PeriodDoc } from './periods.model.js';
import { periodsRepo } from './periods.repo.js';

/** Alertas cuyo pendiente se arrastra al período siguiente (02 §4.3). */
export const CARRY_ALERT_TYPES = ['pago_no_reportado', 'venta_sin_cobro', 'pendiente_acreditacion'] as const;
const BATCH = 1000;
const SOURCES = ['bank', 'sales'] as const;

export const nextPeriodKey = (key: string): string => {
  const [y, m] = key.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

export interface ClosePeriodResult {
  status: 'closed' | 'already-closed';
  toPeriodId: string;
  count: number;
}

/**
 * Proceso de cierre (02 §4.3): idempotente y reanudable desde `closing`, sin transacción gigante.
 * Cada paso se puede repetir: el arrastre es un upsert por (destino, fuente, origen) y las copias
 * llevan `rowHash = H(txIdOriginal)` (único por import), así que reinsertar no duplica.
 * El período cerrado no se modifica hasta el último paso.
 */
export async function closePeriod(periodId: string | Types.ObjectId, log?: Pick<Logger, 'info' | 'error'>): Promise<ClosePeriodResult> {
  const period = await periodsRepo.findByIdUnscoped(new Types.ObjectId(periodId));
  if (!period) throw new Error('El período a cerrar no existe');
  if (period.status === 'closed' && period.carryover) {
    return { status: 'already-closed', toPeriodId: String(period.carryover.toPeriodId), count: Number(period.carryover.count ?? 0) };
  }
  if (period.status !== 'closing') throw new Error(`El período no está en cierre (estado ${period.status})`);

  const target = await periodsRepo.ensureByKey(period.businessId.toString(), nextPeriodKey(period.key));
  if (target.status !== 'open') {
    log?.error({ periodId: String(period._id), targetId: String(target._id), targetStatus: target.status }, 'cierre detenido: el período destino no está abierto');
    throw new Error(`El período destino ${target.key} no está abierto (${target.status}); el cierre queda en «closing»`);
  }

  const rec = await reconciliationsRepo.findByPeriod(period.businessId, period._id);
  if (!rec?.activeRunId) throw new Error('El período no tiene una corrida activa');

  const imports = await ensureCarryoverImports(period, target);
  await copyPendings(period, target, rec.activeRunId, imports);

  const importIds: Types.ObjectId[] = [];
  let count = 0;
  for (const source of SOURCES) {
    const id = imports[source];
    const rows = await TransactionModel.countDocuments({ importId: id }).exec();
    await ImportModel.updateOne(
      { _id: id },
      { $set: { status: 'done', stats: { rows, inserted: rows, dupInFile: 0, dupCrossImport: 0, outOfPeriod: 0, rejected: 0 }, finishedAt: new Date() } },
    ).exec();
    importIds.push(id);
    count += rows;
  }
  await periodsRepo.setCarriedIn(target._id, { fromPeriodId: period._id, importIds, count });
  await periodsRepo.completeClose(period._id, { toPeriodId: target._id, importIds, count });
  log?.info({ periodId: String(period._id), toPeriodId: String(target._id), count }, 'período cerrado');
  return { status: 'closed', toPeriodId: target._id.toString(), count };
}

/** Un import sintético `carryover` por fuente en el destino (upsert idempotente). */
async function ensureCarryoverImports(period: PeriodDoc, target: PeriodDoc): Promise<Record<(typeof SOURCES)[number], Types.ObjectId>> {
  const out = {} as Record<(typeof SOURCES)[number], Types.ObjectId>;
  for (const source of SOURCES) {
    const imp = await ImportModel.findOneAndUpdate(
      { businessId: period.businessId, periodId: target._id, source, kind: 'carryover', carriedFromPeriodId: period._id },
      { $setOnInsert: { status: 'processing', stats: {} } },
      { upsert: true, returnDocument: 'after' },
    )
      .lean<{ _id: Types.ObjectId }>()
      .exec();
    if (!imp) throw new Error('no se pudo crear el import de arrastre');
    out[source] = imp._id;
  }
  return out;
}

/** Cursor sobre las alertas pendientes abiertas de la corrida activa; copia en lotes de 1000. */
async function copyPendings(
  period: PeriodDoc,
  target: PeriodDoc,
  runId: Types.ObjectId,
  imports: Record<(typeof SOURCES)[number], Types.ObjectId>,
): Promise<void> {
  const cursor = AlertModel.find({
    businessId: period.businessId,
    runId,
    status: 'open',
    type: mongoose.trusted({ $in: [...CARRY_ALERT_TYPES] }),
  })
    .select('txIds')
    .lean<{ txIds: Types.ObjectId[] }[]>()
    .cursor();

  let pending = new Set<string>();
  const flush = async () => {
    if (pending.size === 0) return;
    const ids = [...pending].map((id) => new Types.ObjectId(id));
    pending = new Set();
    const txs = await TransactionModel.find({
      businessId: period.businessId,
      periodId: period._id,
      _id: mongoose.trusted({ $in: ids }),
    })
      .lean<TransactionDoc[]>()
      .exec();
    const now = new Date();
    const docs: NewTransaction[] = [];
    for (const t of txs) {
      const contentHash = toBuffer(t.contentHash);
      if (!contentHash) continue;
      docs.push({
        businessId: period.businessId,
        periodId: target._id,
        importId: imports[t.source],
        source: t.source,
        rowNo: t.rowNo,
        date: t.date,
        day: t.day,
        amountCents: t.amountCents,
        currency: t.currency,
        ...(t.refRaw != null ? { refRaw: t.refRaw } : {}),
        refText: t.refText ?? '',
        refNums: t.refNums ?? [],
        refSig: t.refSig ?? '',
        ...(t.description != null ? { description: t.description } : {}),
        ...(t.counterparty != null ? { counterparty: t.counterparty } : {}),
        channel: t.channel ?? 'unknown',
        ...(t.processor != null ? { processor: t.processor } : {}),
        contentHash,
        rowHash: hash16(t._id.toString()),
        carriedFromTxId: t._id,
        createdAt: now,
        updatedAt: now,
      });
    }
    await transactionsRepo.insertBatch(docs);
  };

  for await (const alert of cursor) {
    for (const id of alert.txIds) pending.add(id.toString());
    if (pending.size >= BATCH) await flush();
  }
  await flush();
}
