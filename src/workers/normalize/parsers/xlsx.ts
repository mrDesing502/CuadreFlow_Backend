import { SaxesParser, type SaxesTagPlain } from 'saxes';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { DataError } from '../../../lib/files/errors.js';
import { readCentralDirectory } from '../../../lib/files/zipScan.js';
import { DEFAULT_LIMITS, type Cell, type ParserLimits, type RawRow } from './types.js';

/**
 * Lector XLSX propio por streams (yauzl + saxes) en lugar de exceljs:
 * - el directorio central es la única fuente de verdad (sin ambigüedad local/central);
 * - cada parte descomprimida pasa por un contador de bytes (respaldo del pre-scan, 04);
 * - sin DOCTYPE/entidades (XXE), y fechas como serial de Excel (nunca un Date local, 03 §1.1).
 */

const MAX_SHARED_STRINGS = 1_000_000;
const MAX_SMALL_PART = 8 * 1024 * 1024;
const BUILTIN_DATE_FMTS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

const local = (name: string) => {
  const i = name.indexOf(':');
  return i === -1 ? name : name.slice(i + 1);
};

/** ¿El código de formato numérico es de fecha? Ignora literales "..." , [..] y escapes. */
export function isDateFormatCode(code: string): boolean {
  const clean = code
    .slice(0, 256)
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .replace(/General/gi, '');
  if (/[dy]/i.test(clean)) return true;
  return /m/i.test(clean) && !/[0#?]/.test(clean);
}

/** "AB12" → 27 (0-based). */
export function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
    if (n > 20_000) break;
  }
  return n - 1;
}

/** Cuenta bytes descomprimidos (total) y la racha más larga sin '<' (celdas/atributos gigantes). */
class ByteGuard {
  total = 0;
  private run = 0;
  constructor(private readonly limits: ParserLimits) {}
  check(chunk: Buffer) {
    this.total += chunk.length;
    if (this.total > this.limits.maxUncompressedBytes) {
      throw new DataError('ZIP_LIMIT', 'El .xlsx descomprimido supera el tamaño permitido');
    }
    let from = 0;
    for (;;) {
      const idx = chunk.indexOf(0x3c, from);
      if (idx === -1) {
        this.run += chunk.length - from;
        break;
      }
      this.run += idx - from;
      if (this.run > this.limits.maxRecordBytes * 4) break;
      this.run = 0;
      from = idx + 1;
    }
    if (this.run > this.limits.maxRecordBytes * 4) {
      throw new DataError('FILE_LIMIT', 'Una celda del archivo supera el tamaño máximo permitido');
    }
  }
}

function newParser(): SaxesParser {
  const p = new SaxesParser({ xmlns: false });
  p.on('doctype', () => {
    throw new DataError('UNSUPPORTED_FILE', 'El .xlsx contiene declaraciones no permitidas');
  });
  return p;
}

/** Recorre una parte XML con SAX; `onChunkDone` permite drenar resultados entre chunks. */
async function* streamPart(
  zip: ZipFile,
  entry: Entry,
  guard: ByteGuard,
  parser: SaxesParser,
): AsyncGenerator<void> {
  const stream = await zip.openReadStreamPromise(entry);
  const decoder = new TextDecoder('utf-8');
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      guard.check(chunk);
      try {
        parser.write(decoder.decode(chunk, { stream: true }));
      } catch (err) {
        if (err instanceof DataError) throw err;
        throw new DataError('UNSUPPORTED_FILE', 'El .xlsx está mal formado');
      }
      yield;
    }
    try {
      parser.write(decoder.decode());
      parser.close();
    } catch (err) {
      if (err instanceof DataError) throw err;
      throw new DataError('UNSUPPORTED_FILE', 'El .xlsx está mal formado');
    }
  } finally {
    stream.destroy();
  }
}

async function consumePart(zip: ZipFile, entry: Entry, guard: ByteGuard, parser: SaxesParser, max = MAX_SMALL_PART) {
  if (entry.uncompressedSize > max) throw new DataError('ZIP_LIMIT', 'Una parte del .xlsx es demasiado grande');
  await drain(streamPart(zip, entry, guard, parser));
}

async function drain(gen: AsyncGenerator<void>): Promise<void> {
  for (;;) {
    if ((await gen.next()).done) return;
  }
}

interface WorkbookInfo {
  date1904: boolean;
  sheets: { name: string; target: string }[];
}

async function readWorkbook(zip: ZipFile, entries: Map<string, Entry>, guard: ByteGuard): Promise<WorkbookInfo> {
  const wb = entries.get('xl/workbook.xml');
  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  if (!wb || !relsEntry) throw new DataError('UNSUPPORTED_FILE', 'El archivo no es un libro .xlsx');

  const rels = new Map<string, string>();
  const rp = newParser();
  rp.on('opentag', (t: SaxesTagPlain) => {
    if (local(t.name) === 'Relationship') {
      const id = t.attributes.Id;
      const target = t.attributes.Target;
      if (typeof id === 'string' && typeof target === 'string') rels.set(id, target);
    }
  });
  await consumePart(zip, relsEntry, guard, rp);

  const info: WorkbookInfo = { date1904: false, sheets: [] };
  const wp = newParser();
  wp.on('opentag', (t: SaxesTagPlain) => {
    const n = local(t.name);
    if (n === 'workbookPr') {
      const v = t.attributes.date1904;
      info.date1904 = v === '1' || v === 'true';
    } else if (n === 'sheet') {
      const rid = t.attributes['r:id'] ?? Object.entries(t.attributes).find(([k]) => local(k) === 'id')?.[1];
      const target = typeof rid === 'string' ? rels.get(rid) : undefined;
      if (target) {
        const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
        info.sheets.push({ name: String(t.attributes.name ?? ''), target: path.replace(/\/\.\//g, '/') });
      }
    }
  });
  await consumePart(zip, wb, guard, wp);
  return info;
}

async function readDateStyles(zip: ZipFile, entry: Entry | undefined, guard: ByteGuard): Promise<boolean[]> {
  if (!entry) return [];
  const custom = new Map<number, string>();
  const xfs: boolean[] = [];
  const pending: number[] = [];
  let inCellXfs = false;
  const p = newParser();
  p.on('opentag', (t: SaxesTagPlain) => {
    const n = local(t.name);
    if (n === 'numFmt') custom.set(Number(t.attributes.numFmtId), String(t.attributes.formatCode ?? ''));
    else if (n === 'cellXfs') inCellXfs = true;
    else if (n === 'xf' && inCellXfs) pending.push(Number(t.attributes.numFmtId ?? 0));
  });
  p.on('closetag', (t: SaxesTagPlain) => {
    if (local(t.name) === 'cellXfs') inCellXfs = false;
  });
  await consumePart(zip, entry, guard, p);
  for (const id of pending) {
    const code = custom.get(id);
    xfs.push(code !== undefined ? isDateFormatCode(code) : BUILTIN_DATE_FMTS.has(id));
  }
  return xfs;
}

async function readSharedStrings(
  zip: ZipFile,
  entry: Entry | undefined,
  guard: ByteGuard,
  limits: ParserLimits,
): Promise<string[]> {
  if (!entry) return [];
  const out: string[] = [];
  let buf = '';
  let inSi = false;
  let inT = false;
  let inPhonetic = false;
  const p = newParser();
  p.on('opentag', (t: SaxesTagPlain) => {
    const n = local(t.name);
    if (n === 'si') {
      inSi = true;
      buf = '';
    } else if (n === 't' && inSi && !inPhonetic) inT = true;
    else if (n === 'rPh') inPhonetic = true;
  });
  p.on('text', (text: string) => {
    if (inT && buf.length < limits.maxCellChars) buf += text;
  });
  p.on('closetag', (t: SaxesTagPlain) => {
    const n = local(t.name);
    if (n === 't') inT = false;
    else if (n === 'rPh') inPhonetic = false;
    else if (n === 'si') {
      inSi = false;
      if (out.length >= MAX_SHARED_STRINGS) throw new DataError('FILE_LIMIT', 'El .xlsx tiene demasiados textos');
      out.push(buf.slice(0, limits.maxCellChars));
    }
  });
  await drain(streamPart(zip, entry, guard, p));
  return out;
}

function pickSheet(info: WorkbookInfo, sheet: string | number | undefined): string {
  let chosen: { target: string } | undefined;
  if (typeof sheet === 'number') chosen = info.sheets[sheet];
  else if (typeof sheet === 'string') chosen = info.sheets.find((s) => s.name.trim().toLowerCase() === sheet.trim().toLowerCase());
  else chosen = info.sheets[0];
  if (!chosen) throw new DataError('TEMPLATE_MISMATCH', 'La hoja indicada en la plantilla no existe');
  return chosen.target;
}

/**
 * Filas de una hoja como celdas crudas, en streaming con contrapresión: entre chunks
 * descomprimidos se entregan las filas ya completas y no se lee más hasta que el consumidor pide.
 */
export async function* readXlsxRows(
  path: string,
  opts: { sheet?: string | number; limits?: ParserLimits } = {},
): AsyncGenerator<RawRow> {
  const limits = opts.limits ?? DEFAULT_LIMITS;
  let zip: ZipFile;
  try {
    zip = await yauzl.openPromise(path, { lazyEntries: true, autoClose: false, strictFileNames: true });
  } catch {
    throw new DataError('UNSUPPORTED_FILE', 'El archivo no es un .xlsx válido');
  }
  try {
    const list = await readCentralDirectory(zip).catch((err: unknown) => {
      throw err instanceof DataError ? err : new DataError('UNSUPPORTED_FILE', 'El archivo no es un .xlsx válido');
    });
    const entries = new Map<string, Entry>(list.map((e) => [e.fileName, e]));
    const guard = new ByteGuard(limits);
    const wb = await readWorkbook(zip, entries, guard);
    const dateStyles = await readDateStyles(zip, entries.get('xl/styles.xml'), guard);
    const shared = await readSharedStrings(zip, entries.get('xl/sharedStrings.xml'), guard, limits);
    const sheetEntry = entries.get(pickSheet(wb, opts.sheet));
    if (!sheetEntry) throw new DataError('UNSUPPORTED_FILE', 'El .xlsx no contiene la hoja');

    const ready: RawRow[] = [];
    let cells: Cell[] = [];
    let rowNo = 0;
    let nextCol = 0;
    let cell: { col: number; t: string; s: number } | null = null;
    let text = '';
    let capture = false;
    let inIs = false;

    const p = newParser();
    p.on('opentag', (t: SaxesTagPlain) => {
      const n = local(t.name);
      if (n === 'row') {
        cells = [];
        nextCol = 0;
        const r = Number(t.attributes.r);
        rowNo = Number.isInteger(r) && r > 0 ? r : rowNo + 1;
      } else if (n === 'c') {
        const ref = t.attributes.r;
        const col = typeof ref === 'string' ? columnIndex(ref) : nextCol;
        cell = { col: col >= 0 ? col : nextCol, t: String(t.attributes.t ?? 'n'), s: Number(t.attributes.s ?? 0) };
        text = '';
      } else if (n === 'is') inIs = true;
      else if (cell && (n === 'v' || (n === 't' && inIs))) capture = true;
    });
    p.on('text', (chunk: string) => {
      if (capture && text.length < limits.maxCellChars) text += chunk;
    });
    p.on('closetag', (t: SaxesTagPlain) => {
      const n = local(t.name);
      if (n === 'v' || n === 't') capture = false;
      else if (n === 'is') inIs = false;
      else if (n === 'c' && cell) {
        let value: Cell = '';
        const raw = text.slice(0, limits.maxCellChars);
        switch (cell.t) {
          case 's':
            value = shared[Number(raw)] ?? '';
            break;
          case 'inlineStr':
          case 'str':
          case 'd':
            value = raw;
            break;
          case 'b':
            value = raw === '1' ? 'TRUE' : 'FALSE';
            break;
          case 'e':
            value = '';
            break;
          default: {
            const num = raw.trim() === '' ? Number.NaN : Number(raw);
            if (Number.isFinite(num)) {
              value = dateStyles[cell.s] ? { kind: 'xlsxDate', serial: wb.date1904 ? num + 1462 : num } : num;
            }
          }
        }
        const empty = value === '';
        if (!empty) {
          if (cell.col >= limits.maxCols) {
            throw new DataError('FILE_LIMIT', `El archivo tiene más de ${limits.maxCols} columnas`);
          }
          while (cells.length < cell.col) cells.push('');
          cells[cell.col] = value;
        }
        nextCol = cell.col + 1;
        cell = null;
      } else if (n === 'row') {
        ready.push({ rowNo, cells });
        cells = [];
      }
    });

    const parts = streamPart(zip, sheetEntry, guard, p);
    while (!(await parts.next()).done) {
      while (ready.length > 0) {
        const batch = ready.splice(0, ready.length);
        for (const r of batch) yield r;
      }
    }
    for (const r of ready.splice(0, ready.length)) yield r;
  } finally {
    zip.close();
  }
}
