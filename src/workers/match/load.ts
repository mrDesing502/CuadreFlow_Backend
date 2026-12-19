import mongoose, { type Types } from 'mongoose';
import { parseCardInfo, type AliasPair, type EngineTx, type InheritedDecision } from '../../engine/index.js';
import { toBuffer } from '../../lib/db/mongo.js';
import type { Channel } from '../../lib/normalize/reference.js';
import { AliasModel, aliasUsable } from '../../modules/aliases/aliases.model.js';
import { AlertModel } from '../../modules/alerts/alerts.model.js';
import { MatchModel } from '../../modules/matches/matches.model.js';
import { TransactionModel } from '../../modules/transactions/transactions.model.js';

/** Proyección mínima de `transactions` que necesita el motor (02 §3.2). */
export const PROJECTION = {
  _id: 1,
  importId: 1,
  source: 1,
  rowNo: 1,
  day: 1,
  amountCents: 1,
  currency: 1,
  refRaw: 1,
  refText: 1,
  refNums: 1,
  refSig: 1,
  description: 1,
  channel: 1,
  processor: 1,
  contentHash: 1,
  dup: 1,
  outOfPeriod: 1,
  carriedFromTxId: 1,
} as const;

export interface TxRow {
  _id: Types.ObjectId;
  importId: Types.ObjectId;
  source: 'bank' | 'sales';
  rowNo: number;
  day: number;
  amountCents: number;
  currency: string;
  refRaw?: string;
  refText?: string;
  refNums?: string[];
  refSig?: string;
  description?: string;
  channel?: string;
  processor?: string;
  contentHash?: unknown;
  dup?: { inFile?: boolean; ofTxId?: Types.ObjectId };
  outOfPeriod?: boolean;
  carriedFromTxId?: Types.ObjectId;
}

export interface LoadedTxs {
  bank: EngineTx[];
  sales: EngineTx[];
  /** Texto a mostrar por transacción (refBank/refSales desnormalizados en matches). */
  labels: Map<string, string>;
}

/** Fila de `transactions` → `EngineTx` (sin `dupOf`, que depende del resto del import). */
export function toEngineTx(r: TxRow): EngineTx {
  const channel = (r.channel ?? 'unknown') as Channel;
  const card = r.source === 'sales' && channel === 'card' ? parseCardInfo(r.description ?? r.refRaw) : { cardType: null, installments: 1 };
  const tx: EngineTx = {
    id: r._id.toString(),
    importId: r.importId.toString(),
    rowNo: r.rowNo,
    day: r.day,
    amountCents: r.amountCents,
    currency: r.currency,
    channel,
    processor: r.processor ?? null,
    cardType: card.cardType,
    installments: card.installments,
    refText: r.refText ?? '',
    refNums: r.refNums ?? [],
    refSig: r.refSig ?? '',
    outOfPeriod: r.outOfPeriod === true,
  };
  if (r.carriedFromTxId) tx.carried = true;
  return tx;
}

/**
 * Lee las transacciones de los imports de la corrida con cursor `lean` (sin hidratar) y las
 * convierte a `EngineTx`. Un duplicado dentro del archivo (`dup.inFile`) apunta a la primera fila
 * con el mismo `contentHash` del mismo import; uno entre imports, a `dup.ofTxId`.
 */
export async function loadTransactions(businessId: Types.ObjectId, importIds: readonly Types.ObjectId[]): Promise<LoadedTxs> {
  const rows: TxRow[] = [];
  const cursor = TransactionModel.find(
    { businessId, importId: mongoose.trusted({ $in: [...importIds] }) },
    PROJECTION,
  )
    .lean<TxRow[]>()
    .cursor({ batchSize: 5000 });
  for await (const r of cursor) rows.push(r as TxRow);

  // Original de cada contenido por import: la fila no duplicada de menor número.
  const firstByContent = new Map<string, { id: string; rowNo: number }>();
  for (const r of rows) {
    if (r.dup?.inFile) continue;
    const h = toBuffer(r.contentHash)?.toString('base64');
    if (!h) continue;
    const key = `${r.importId.toString()}|${h}`;
    const prev = firstByContent.get(key);
    if (!prev || r.rowNo < prev.rowNo) firstByContent.set(key, { id: r._id.toString(), rowNo: r.rowNo });
  }

  const out: LoadedTxs = { bank: [], sales: [], labels: new Map() };
  for (const r of rows) {
    const id = r._id.toString();
    const tx = toEngineTx(r);
    if (r.dup?.ofTxId) tx.dupOf = r.dup.ofTxId.toString();
    else if (r.dup?.inFile) {
      const h = toBuffer(r.contentHash)?.toString('base64');
      tx.dupOf = (h && firstByContent.get(`${r.importId.toString()}|${h}`)?.id) || '';
    }
    out[r.source].push(tx);
    out.labels.set(id, (r.description || r.refRaw || '').slice(0, 120));
  }
  return out;
}

export async function loadAliases(businessId: Types.ObjectId): Promise<AliasPair[]> {
  const docs = await AliasModel.find({ businessId }, { bankSig: 1, salesSig: 1, hits: 1, rejects: 1 })
    .lean<{ bankSig: string; salesSig: string; hits: number; rejects: number }[]>()
    .exec();
  return docs.filter(aliasUsable).map((a) => ({ bankSig: a.bankSig, salesSig: a.salesSig }));
}

/** Decisiones manuales (confirmado/rechazado) y alertas descartadas de la corrida anterior (02 §4.4). */
export async function loadInherited(
  businessId: Types.ObjectId,
  seededFromRunId: Types.ObjectId | null | undefined,
): Promise<{ decisions: InheritedDecision[]; dismissedAlertKeys: Set<string> }> {
  if (!seededFromRunId) return { decisions: [], dismissedAlertKeys: new Set() };
  const [matches, alerts] = await Promise.all([
    MatchModel.find(
      { businessId, runId: seededFromRunId, status: mongoose.trusted({ $in: ['confirmed', 'rejected'] }) },
      { _id: 1, status: 1, bankTxIds: 1, salesTxIds: 1 },
    )
      .lean<{ _id: Types.ObjectId; status: 'confirmed' | 'rejected'; bankTxIds: Types.ObjectId[]; salesTxIds: Types.ObjectId[] }[]>()
      .exec(),
    AlertModel.find({ businessId, runId: seededFromRunId, status: 'dismissed' }, { alertKey: 1 })
      .lean<{ alertKey: unknown }[]>()
      .exec(),
  ]);
  return {
    decisions: matches.map((m) => ({
      matchId: m._id.toString(),
      status: m.status,
      bankIds: m.bankTxIds.map(String),
      salesIds: m.salesTxIds.map(String),
    })),
    dismissedAlertKeys: new Set(alerts.map((a) => toBuffer(a.alertKey)?.toString('hex') ?? '').filter(Boolean)),
  };
}
