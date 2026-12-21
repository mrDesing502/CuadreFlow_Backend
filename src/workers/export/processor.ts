import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnrecoverableError, type Job, type Processor } from 'bullmq';
import mongoose, { Types } from 'mongoose';
import type { Logger } from 'pino';
import { writeXlsx, type XlsxCell } from '../../lib/export/xlsx.js';
import { PdfDocument } from '../../lib/export/pdf.js';
import { dayToIso } from '../../lib/normalize/dates.js';
import { rowKey } from '../../lib/normalize/rowKey.js';
import { jobPayloadSchemas } from '../../lib/queue/queues.js';
import type { Storage } from '../../lib/storage/index.js';
import { AlertModel } from '../../modules/alerts/alerts.model.js';
import { EXPORT_CONTENT_TYPES, type ExportDoc } from '../../modules/exports/exports.model.js';
import { exportsRepo } from '../../modules/exports/exports.repo.js';
import { MatchModel } from '../../modules/matches/matches.model.js';
import { periodsRepo } from '../../modules/periods/periods.repo.js';
import { reconciliationsRepo } from '../../modules/reconciliations/reconciliations.repo.js';
import { TransactionModel } from '../../modules/transactions/transactions.model.js';

export interface ExportDeps {
  log: Logger;
  exports: Storage;
  ttlHours: number;
  now?: () => number;
}

const BATCH = 500;
const PDF_MAX_ALERTS = 200;
const GENERIC_FAILURE = 'No se pudo generar la exportación; intenta de nuevo';

type Progress = (phase: string, processed: number) => Promise<void>;

interface Summary {
  periodKey: string;
  runNo: number;
  startsAt: Date;
  endsAt: Date;
  finishedAt?: Date;
  matchCounts: Record<string, number>;
  /** Auto + confirmed: dinero conciliado. */
  reconciled: { count: number; bankCents: number; salesCents: number };
  /** Sugeridos aún sin revisar. */
  suggested: { count: number; bankCents: number; salesCents: number };
  alertsByType: Record<string, { open: number; amountCents: number }>;
  alertsOpen: number;
  totalMatches: number;
}

export function fmtCents(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${whole}.${String(abs % 100).padStart(2, '0')}`;
}

async function buildSummary(exp: ExportDoc): Promise<Summary> {
  const run = await reconciliationsRepo.findRunUnscoped(exp.runId);
  if (!run || run.status !== 'done' || run.businessId.toString() !== exp.businessId.toString()) {
    throw new UnrecoverableError('La corrida de la exportación ya no existe');
  }
  const period = await periodsRepo.findByIdUnscoped(exp.periodId);
  if (!period) throw new UnrecoverableError('El período de la exportación ya no existe');
  const base = { businessId: exp.businessId, runId: exp.runId };
  const [byStatus, byType] = await Promise.all([
    MatchModel.aggregate<{ _id: string; n: number; bank: number; sales: number }>([
      { $match: base },
      { $group: { _id: '$status', n: { $sum: 1 }, bank: { $sum: '$bankAmountCents' }, sales: { $sum: '$salesAmountCents' } } },
    ]),
    AlertModel.aggregate<{ _id: string; n: number; amount: number }>([
      { $match: { ...base, status: 'open' } },
      { $group: { _id: '$type', n: { $sum: 1 }, amount: { $sum: '$amountCents' } } },
    ]),
  ]);
  const matchCounts: Record<string, number> = {};
  const reconciled = { count: 0, bankCents: 0, salesCents: 0 };
  const suggested = { count: 0, bankCents: 0, salesCents: 0 };
  let totalMatches = 0;
  for (const s of byStatus) {
    matchCounts[s._id] = s.n;
    totalMatches += s.n;
    const target = s._id === 'auto' || s._id === 'confirmed' ? reconciled : s._id === 'suggested' ? suggested : null;
    if (target) {
      target.count += s.n;
      target.bankCents += s.bank;
      target.salesCents += s.sales;
    }
  }
  const alertsByType: Summary['alertsByType'] = {};
  let alertsOpen = 0;
  for (const a of byType) {
    alertsByType[a._id] = { open: a.n, amountCents: a.amount };
    alertsOpen += a.n;
  }
  return {
    periodKey: period.key,
    runNo: run.runNo,
    startsAt: period.startsAt,
    endsAt: period.endsAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    matchCounts,
    reconciled,
    suggested,
    alertsByType,
    alertsOpen,
    totalMatches,
  };
}

function summaryRows(s: Summary, now: Date): XlsxCell[][] {
  // Columnas: Concepto, Valor (texto), Cantidad (entero), Monto (centavos).
  const rows: XlsxCell[][] = [
    ['Período', s.periodKey, null, null],
    ['Desde', s.startsAt.toISOString().slice(0, 10), null, null],
    ['Hasta (exclusivo)', s.endsAt.toISOString().slice(0, 10), null, null],
    ['Corrida', String(s.runNo), null, null],
    ['Corrida terminada', s.finishedAt ? s.finishedAt.toISOString() : '', null, null],
    ['Generado', now.toISOString(), null, null],
  ];
  for (const st of ['auto', 'confirmed', 'suggested', 'rejected']) rows.push([`Matches ${st}`, null, s.matchCounts[st] ?? 0, null]);
  rows.push(
    ['Conciliado: banco', null, s.reconciled.count, s.reconciled.bankCents],
    ['Conciliado: ventas', null, s.reconciled.count, s.reconciled.salesCents],
    ['Sugerido sin revisar: banco', null, s.suggested.count, s.suggested.bankCents],
    ['Sugerido sin revisar: ventas', null, s.suggested.count, s.suggested.salesCents],
  );
  for (const [type, v] of Object.entries(s.alertsByType)) rows.push([`Alertas abiertas: ${type}`, null, v.open, v.amountCents]);
  rows.push(['Alertas abiertas: total', null, s.alertsOpen, null]);
  return rows;
}

/** Líneas de texto del resumen (PDF). */
function summaryLines(s: Summary): string[][] {
  const out: string[][] = [
    ['Período', s.periodKey],
    ['Rango', `${s.startsAt.toISOString().slice(0, 10)} a ${s.endsAt.toISOString().slice(0, 10)} (exclusivo)`],
    ['Corrida', String(s.runNo)],
  ];
  for (const st of ['auto', 'confirmed', 'suggested', 'rejected']) out.push([`Matches ${st}`, String(s.matchCounts[st] ?? 0)]);
  out.push(
    ['Conciliado: banco', fmtCents(s.reconciled.bankCents)],
    ['Conciliado: ventas', fmtCents(s.reconciled.salesCents)],
    ['Sugerido sin revisar: banco', fmtCents(s.suggested.bankCents)],
    ['Sugerido sin revisar: ventas', fmtCents(s.suggested.salesCents)],
  );
  for (const [type, v] of Object.entries(s.alertsByType)) out.push([`Alertas abiertas: ${type}`, `${v.open} (${fmtCents(v.amountCents)})`]);
  out.push(['Alertas abiertas: total', String(s.alertsOpen)]);
  return out;
}

interface TxInfo {
  source: 'bank' | 'sales';
  rowNo: number;
  refRaw?: string;
}

async function loadTxInfo(businessId: Types.ObjectId, ids: Types.ObjectId[]): Promise<Map<string, TxInfo>> {
  const map = new Map<string, TxInfo>();
  if (ids.length === 0) return map;
  const docs = await TransactionModel.find({ businessId, _id: mongoose.trusted({ $in: ids }) })
    .select({ source: 1, rowNo: 1, refRaw: 1 })
    .lean<Array<{ _id: Types.ObjectId } & TxInfo>>()
    .exec();
  for (const d of docs) map.set(d._id.toString(), d);
  return map;
}

const keysOf = (ids: Types.ObjectId[], info: Map<string, TxInfo>): string =>
  ids
    .map((id) => info.get(id.toString()))
    .filter((t): t is TxInfo => !!t)
    .map((t) => rowKey(t.source, t.rowNo))
    .join(', ');

interface MatchLean {
  _id: Types.ObjectId;
  status: string;
  pass: string;
  score: number;
  bankTxIds: Types.ObjectId[];
  salesTxIds: Types.ObjectId[];
  bankAmountCents: number;
  salesAmountCents: number;
  expectedCents: number;
  diffCents: number;
  dayMin: number;
  refBank?: string;
  refSales?: string;
  kind: string;
}

async function* matchRows(exp: ExportDoc, progress: Progress): AsyncGenerator<XlsxCell[]> {
  const cursor = MatchModel.find({ businessId: exp.businessId, runId: exp.runId }).lean<MatchLean[]>().batchSize(BATCH).cursor();
  let batch: MatchLean[] = [];
  let processed = 0;
  async function* flush(): AsyncGenerator<XlsxCell[]> {
    const info = await loadTxInfo(exp.businessId, batch.flatMap((m) => [...m.bankTxIds, ...m.salesTxIds]));
    for (const m of batch) {
      yield [
        m.status,
        m.pass,
        m.kind,
        m.score,
        keysOf(m.bankTxIds, info),
        keysOf(m.salesTxIds, info),
        dayToIso(m.dayMin),
        m.refBank ?? '',
        m.refSales ?? '',
        m.bankAmountCents,
        m.salesAmountCents,
        m.expectedCents,
        m.diffCents,
      ];
    }
    processed += batch.length;
    batch = [];
    await progress('matches', processed);
  }
  try {
    for await (const m of cursor) {
      batch.push(m);
      if (batch.length >= BATCH) yield* flush();
    }
    if (batch.length > 0) yield* flush();
  } finally {
    await cursor.close().catch(() => undefined);
  }
}

interface AlertLean {
  _id: Types.ObjectId;
  type: string;
  severity: string;
  amountCents: number;
  currency: string;
  txIds: Types.ObjectId[];
  day: number;
  carried?: boolean;
  reason?: { message?: string };
}

async function enrichAlerts(exp: ExportDoc, alerts: AlertLean[]): Promise<Array<{ a: AlertLean; ref: string; rows: string }>> {
  const info = await loadTxInfo(exp.businessId, alerts.flatMap((a) => a.txIds));
  return alerts.map((a) => {
    const txs = a.txIds.map((id) => info.get(id.toString())).filter((t): t is TxInfo => !!t);
    return { a, ref: txs.map((t) => t.refRaw ?? '').filter(Boolean).join(', '), rows: keysOf(a.txIds, info) };
  });
}

const alertFilter = (exp: ExportDoc) => ({ businessId: exp.businessId, runId: exp.runId, status: 'open' as const });

async function* alertRows(exp: ExportDoc, progress: Progress): AsyncGenerator<XlsxCell[]> {
  const cursor = AlertModel.find(alertFilter(exp)).sort({ severityRank: -1, _id: -1 }).lean<AlertLean[]>().batchSize(BATCH).cursor();
  let batch: AlertLean[] = [];
  let processed = 0;
  async function* flush(): AsyncGenerator<XlsxCell[]> {
    for (const { a, ref, rows } of await enrichAlerts(exp, batch)) {
      yield [a.type, a.severity, a.amountCents, a.currency, dayToIso(a.day), ref, rows, a.carried ? 'sí' : 'no', a.reason?.message ?? ''];
    }
    processed += batch.length;
    batch = [];
    await progress('alerts', processed);
  }
  try {
    for await (const a of cursor) {
      batch.push(a);
      if (batch.length >= BATCH) yield* flush();
    }
    if (batch.length > 0) yield* flush();
  } finally {
    await cursor.close().catch(() => undefined);
  }
}

async function writeXlsxFile(exp: ExportDoc, s: Summary, tmp: string, now: Date, progress: Progress): Promise<void> {
  await writeXlsx(tmp, [
    {
      name: 'Resumen',
      columns: [
        { header: 'Concepto', kind: 'text', width: 34 },
        { header: 'Valor', kind: 'text', width: 28 },
        { header: 'Cantidad', kind: 'int', width: 12 },
        { header: 'Monto', kind: 'money', width: 16 },
      ],
      rows: summaryRows(s, now),
    },
    {
      name: 'Matches',
      columns: [
        { header: 'Estado', kind: 'text', width: 12 },
        { header: 'Etapa', kind: 'text', width: 8 },
        { header: 'Tipo', kind: 'text', width: 6 },
        { header: 'Score', kind: 'int', width: 8 },
        { header: 'Filas banco', kind: 'text', width: 20 },
        { header: 'Filas ventas', kind: 'text', width: 20 },
        { header: 'Fecha', kind: 'text', width: 12 },
        { header: 'Ref. banco', kind: 'text', width: 24 },
        { header: 'Ref. ventas', kind: 'text', width: 24 },
        { header: 'Monto banco', kind: 'money', width: 14 },
        { header: 'Monto ventas', kind: 'money', width: 14 },
        { header: 'Monto esperado', kind: 'money', width: 14 },
        { header: 'Diferencia', kind: 'money', width: 14 },
      ],
      rows: matchRows(exp, progress),
    },
    {
      name: 'Pendientes',
      columns: [
        { header: 'Tipo', kind: 'text', width: 22 },
        { header: 'Severidad', kind: 'text', width: 10 },
        { header: 'Monto', kind: 'money', width: 14 },
        { header: 'Moneda', kind: 'text', width: 8 },
        { header: 'Fecha', kind: 'text', width: 12 },
        { header: 'Referencia', kind: 'text', width: 28 },
        { header: 'Filas', kind: 'text', width: 20 },
        { header: 'Arrastrada', kind: 'text', width: 10 },
        { header: 'Motivo', kind: 'text', width: 50 },
      ],
      rows: alertRows(exp, progress),
    },
  ]);
}

async function writePdfFile(exp: ExportDoc, s: Summary, tmp: string, now: Date, progress: Progress): Promise<void> {
  const doc = new PdfDocument({ creationDate: now, footerLabel: `CuadreFlow ${s.periodKey}` });
  doc.title(`Conciliación ${s.periodKey}`).heading('Resumen').table(
    [
      { header: 'Concepto', align: 'left', width: 300 },
      { header: 'Valor', align: 'right', width: 195 },
    ],
    summaryLines(s),
  );
  doc.spacer().heading(`Alertas principales (máx. ${PDF_MAX_ALERTS})`);
  const top = await AlertModel.find(alertFilter(exp))
    .sort({ severityRank: -1, amountCents: -1, _id: -1 })
    .limit(PDF_MAX_ALERTS)
    .lean<AlertLean[]>()
    .exec();
  const rows: string[][] = [];
  for (let i = 0; i < top.length; i += BATCH) {
    for (const { a, ref } of await enrichAlerts(exp, top.slice(i, i + BATCH))) {
      rows.push([a.type, a.severity, fmtCents(a.amountCents), dayToIso(a.day), ref]);
    }
  }
  if (rows.length === 0) doc.paragraph('Sin alertas abiertas.');
  else {
    doc.table(
      [
        { header: 'Tipo', align: 'left', width: 120 },
        { header: 'Severidad', align: 'left', width: 65 },
        { header: 'Monto', align: 'right', width: 90 },
        { header: 'Fecha', align: 'left', width: 70 },
        { header: 'Referencia', align: 'left', width: 150 },
      ],
      rows,
    );
  }
  await progress('pdf', rows.length);
  await writeFile(tmp, doc.toBuffer(), { mode: 0o600 });
}

export function createExportProcessor(deps: ExportDeps): Processor {
  return async (job: Job) => {
    const parsed = jobPayloadSchemas.export.safeParse(job.data);
    if (!parsed.success) throw new UnrecoverableError('payload inválido');
    const id = new Types.ObjectId(parsed.data.exportId);
    const existing = await exportsRepo.findByIdUnscoped(id);
    if (!existing) throw new UnrecoverableError('exportación no encontrada');
    const log = deps.log.child({ jobId: job.id, exportId: parsed.data.exportId, businessId: existing.businessId.toString() });
    const exp = await exportsRepo.claim(id);
    if (!exp) {
      log.info({ status: existing.status }, 'exportación ya terminada: nada que hacer');
      return { exportId: parsed.data.exportId, status: 'skipped' };
    }
    const key = `${id.toString()}.${exp.format}`;
    let workDir: string | undefined;
    try {
      // Se genera en un temporal propio y solo el archivo completo pasa al almacén.
      workDir = await mkdtemp(join(tmpdir(), 'cf-export-'));
      const tmp = join(workDir, key);
      const now = new Date(deps.now?.() ?? Date.now());
      const summary = await buildSummary(exp);
      const total = summary.totalMatches + summary.alertsOpen;
      const progress: Progress = async (phase, processed) => {
        await job.updateProgress({ phase, processed, total });
      };
      await progress('summary', 0);
      if (exp.format === 'xlsx') await writeXlsxFile(exp, summary, tmp, now, progress);
      else await writePdfFile(exp, summary, tmp, now, progress);
      const size = (await stat(tmp)).size;
      await deps.exports.put(key, createReadStream(tmp), { contentType: EXPORT_CONTENT_TYPES[exp.format] });
      await exportsRepo.markDone(id, size, new Date(now.getTime() + deps.ttlHours * 3_600_000));
      log.info({ format: exp.format, sizeBytes: size }, 'exportación terminada');
      return { exportId: parsed.data.exportId, status: 'done', sizeBytes: size };
    } catch (err) {
      const attempts = job.opts.attempts ?? 1;
      const last = err instanceof UnrecoverableError || job.attemptsMade + 1 >= attempts;
      log.warn({ err, last }, 'exportación fallida');
      if (last) {
        const reason = err instanceof UnrecoverableError ? err.message : GENERIC_FAILURE;
        await exportsRepo.markFailedFinal(id, reason);
      }
      throw err;
    } finally {
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
