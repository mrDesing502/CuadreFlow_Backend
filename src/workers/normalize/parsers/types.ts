import type { XlsxDate } from '../../../lib/normalize/dates.js';

/** Celda cruda: texto (CSV o xlsx), número (xlsx) o fecha de Excel (serial, sistema 1900). */
export type Cell = string | number | XlsxDate;

export interface RawRow {
  /** Fila física en el archivo (1-based): línea en CSV, `r` de la fila en xlsx. */
  rowNo: number;
  cells: Cell[];
}

/** Topes duros del parser (04, requisito 7). */
export interface ParserLimits {
  maxCols: number;
  maxCellChars: number;
  /** CSV: tamaño máximo de un registro. XLSX: máximo de bytes seguidos sin '<'. */
  maxRecordBytes: number;
  /** XLSX: bytes descomprimidos máximos leídos en total. */
  maxUncompressedBytes: number;
}

export const DEFAULT_LIMITS: ParserLimits = {
  maxCols: 50,
  maxCellChars: 1024,
  maxRecordBytes: 64 * 1024,
  maxUncompressedBytes: 150 * 1024 * 1024,
};

export function isEmptyCell(c: Cell | undefined): boolean {
  return c === undefined || (typeof c === 'string' && c.trim() === '');
}

export function isEmptyRow(cells: readonly Cell[]): boolean {
  return cells.every(isEmptyCell);
}

/** Celda → texto plano (para encabezados, referencias y vista previa). */
export function cellToText(c: Cell | undefined): string {
  if (c === undefined) return '';
  if (typeof c === 'string') return c;
  if (typeof c === 'number') return String(c);
  return `#serial:${c.serial}`;
}
