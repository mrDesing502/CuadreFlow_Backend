import { parseDay, type DateFormat } from '../../../lib/normalize/dates.js';
import { parseAmountCents, parseCurrency, type Currency } from '../../../lib/normalize/money.js';
import { foldText, normalizeRef, type Channel } from '../../../lib/normalize/reference.js';
import { normalizeHeader } from '../../../lib/normalize/text.js';
import type { ErrorDetail } from '../../../lib/http/errors.js';
import { cellToText, isEmptyCell, type Cell } from './types.js';

export type ColumnKey =
  | 'date'
  | 'amount'
  | 'debit'
  | 'credit'
  | 'type'
  | 'reference'
  | 'description'
  | 'currency'
  | 'counterparty';

/** Lo que el worker necesita de la plantilla (se copia al import: `templateSnapshot`). */
export interface TemplateSnapshot {
  source: 'bank' | 'sales';
  fileType: 'csv' | 'xlsx';
  sheet?: string | number | null;
  headerRow: number;
  columns: Partial<Record<ColumnKey, string | number>>;
  parse: {
    dateFormat: DateFormat;
    decimalSep: '.' | ',';
    thousandsSep: ',' | '.' | ' ' | '';
    signMode: 'signed' | 'debitCredit' | 'typeColumn';
    delimiter?: ',' | ';' | '\t' | '|' | null;
    encoding?: 'utf8' | 'latin1' | null;
  };
  defaultCurrency: Currency;
}

export type ResolvedColumns = Partial<Record<ColumnKey, number>>;

/** Columnas obligatorias según el modo de signo. */
export function requiredColumns(signMode: TemplateSnapshot['parse']['signMode']): ColumnKey[] {
  if (signMode === 'debitCredit') return ['date', 'debit', 'credit'];
  if (signMode === 'typeColumn') return ['date', 'amount', 'type'];
  return ['date', 'amount'];
}

/**
 * Encabezado del archivo + plantilla → índice de cada columna. Se usa un `Map` (nunca un objeto
 * indexado por el texto del archivo): un encabezado `__proto__` no contamina nada (04).
 */
export function resolveColumns(
  tpl: Pick<TemplateSnapshot, 'columns' | 'parse'>,
  header: readonly Cell[],
  maxCols = 50,
): { columns: ResolvedColumns; issues: ErrorDetail[] } {
  const byName = new Map<string, number>();
  header.forEach((c, i) => {
    const key = normalizeHeader(cellToText(c));
    if (key !== '' && !byName.has(key)) byName.set(key, i);
  });
  const columns: ResolvedColumns = {};
  const issues: ErrorDetail[] = [];
  for (const [key, ref] of Object.entries(tpl.columns) as [ColumnKey, string | number | undefined][]) {
    if (ref === undefined || ref === null) continue;
    const idx = typeof ref === 'number' ? (ref < maxCols ? ref : undefined) : byName.get(normalizeHeader(ref));
    if (idx === undefined) issues.push({ path: `columns.${key}`, message: 'La columna no existe en el archivo' });
    else columns[key] = idx;
  }
  for (const key of requiredColumns(tpl.parse.signMode)) {
    if (tpl.columns[key] === undefined) issues.push({ path: `columns.${key}`, message: 'Columna obligatoria sin mapear' });
  }
  return { columns, issues };
}

export interface NormalizedRow {
  day: number;
  amountCents: number;
  currency: Currency;
  refRaw?: string;
  description?: string;
  counterparty?: string;
  refText: string;
  refNums: string[];
  refSig: string;
  channel: Channel;
  processor: string | null;
  /** Claves de contenido con normalización ligera (para contentHash). */
  refKey: string;
  descKey: string;
  amountRounded: boolean;
}

export type RowError = { code: string; message: string };
export type RowResult = { ok: true; row: NormalizedRow } | { ok: false; error: RowError };

const fail = (code: string, message: string): RowResult => ({ ok: false, error: { code, message } });

const NEGATIVE_TYPES = new Set(['D', 'DB', 'DEB', 'DEBITO', 'CARGO', 'RETIRO', 'ND', 'DEVOLUCION', 'ANULACION']);
const POSITIVE_TYPES = new Set(['C', 'CR', 'CRED', 'CREDITO', 'ABONO', 'DEPOSITO', 'NC', 'VENTA']);

const text = (c: Cell | undefined, max: number): string | undefined => {
  const t = cellToText(c).replace(/\s+/g, ' ').trim();
  return t === '' ? undefined : t.slice(0, max);
};

/** Fila cruda → campos normalizados (03 §1). Los mensajes nunca incluyen el contenido de la celda. */
export function normalizeRow(cells: readonly Cell[], cols: ResolvedColumns, tpl: TemplateSnapshot): RowResult {
  const at = (k: ColumnKey): Cell | undefined => (cols[k] === undefined ? undefined : cells[cols[k]]);
  const amountOpts = { decimalSep: tpl.parse.decimalSep, thousandsSep: tpl.parse.thousandsSep };

  const day = parseDay(at('date'), { dateFormat: tpl.parse.dateFormat });
  if (day === null) return fail('DATE_INVALID', 'Fecha vacía, imposible o fuera de rango');

  let cents: number;
  let detected: Currency | undefined;
  let rounded: boolean;
  const asAmount = (c: Cell | undefined) => (typeof c === 'object' ? undefined : c);
  if (tpl.parse.signMode === 'debitCredit') {
    const d = at('debit');
    const c = at('credit');
    const dr = isEmptyCell(d) ? null : parseAmountCents(asAmount(d), amountOpts);
    const cr = isEmptyCell(c) ? null : parseAmountCents(asAmount(c), amountOpts);
    if ((dr && !dr.ok) || (cr && !cr.ok)) return fail('AMOUNT_INVALID', 'Monto no válido');
    const dv = dr?.ok ? Math.abs(dr.cents) : 0;
    const cv = cr?.ok ? Math.abs(cr.cents) : 0;
    if (dv !== 0 && cv !== 0) return fail('AMOUNT_BOTH', 'La fila trae débito y crédito a la vez');
    cents = cv - dv;
    detected = (dr?.ok && dr.currency) || (cr?.ok && cr.currency) || undefined;
    rounded = Boolean((dr?.ok && dr.rounded) || (cr?.ok && cr.rounded));
  } else {
    const r = parseAmountCents(asAmount(at('amount')), amountOpts);
    if (!r.ok) return fail(r.code, r.code === 'AMOUNT_OUT_OF_RANGE' ? 'Monto fuera de rango' : 'Monto no válido');
    cents = r.cents;
    detected = r.currency;
    rounded = r.rounded;
    if (tpl.parse.signMode === 'typeColumn') {
      const kind = foldText(cellToText(at('type')), 20);
      if (NEGATIVE_TYPES.has(kind)) cents = -Math.abs(cents);
      else if (POSITIVE_TYPES.has(kind)) cents = Math.abs(cents);
      else return fail('TYPE_INVALID', 'Tipo de movimiento no reconocido');
    }
  }
  if (cents === 0) return fail('AMOUNT_ZERO', 'Monto vacío o en cero');

  let currency: Currency = detected ?? tpl.defaultCurrency;
  if (cols.currency !== undefined && !isEmptyCell(at('currency'))) {
    const c = parseCurrency(cellToText(at('currency')));
    if (!c) return fail('CURRENCY_INVALID', 'Moneda no reconocida');
    currency = c;
  }

  const refRaw = text(at('reference'), 120);
  const description = text(at('description'), 200);
  const counterparty = text(at('counterparty'), 120);
  const ref = normalizeRef([refRaw, description].filter(Boolean).join(' '));
  return {
    ok: true,
    row: {
      day,
      amountCents: cents,
      currency,
      refRaw,
      description,
      counterparty,
      ...ref,
      refKey: foldText(refRaw ?? ''),
      descKey: foldText(description ?? ''),
      amountRounded: rounded,
    },
  };
}
