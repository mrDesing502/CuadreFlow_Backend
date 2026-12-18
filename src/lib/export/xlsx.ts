import { createWriteStream } from 'node:fs';
import { PassThrough, Transform, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { escapeFormula } from '../files/formula.js';

/**
 * Escritor xlsx en streaming (sin exceljs). Cada hoja se escribe a un PassThrough que yazl lee
 * con contrapresión, de modo que la memoria no depende del número de filas. Texto como
 * `inlineStr` (sin sharedStrings), montos como número con formato `#,##0.00`, cabecera en negrita
 * y congelada. Zip determinista (mtime fijo).
 */

export type XlsxCell = string | number | null;
export interface XlsxColumn {
  header: string;
  /** `money` recibe centavos enteros y escribe centavos/100; `int` número sin formato. */
  kind: 'text' | 'money' | 'int';
  width?: number;
}
export interface XlsxSheet {
  name: string;
  columns: XlsxColumn[];
  rows: AsyncIterable<XlsxCell[]> | Iterable<XlsxCell[]>;
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const FIXED_ISO = '2026-01-01T00:00:00Z';
const FLUSH_BYTES = 64 * 1024;
const STYLE_BOLD = 1;
const STYLE_MONEY = 2;

// Controles inválidos en XML 1.0 (se conservan \t \n \r) y surrogates sueltos.
// eslint-disable-next-line no-control-regex
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function xmlEscape(s: string): string {
  return s
    .replace(INVALID_XML, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;');
}

function colName(i: number): string {
  let n = i + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Nombres de hoja: sin `[]:*?/\`, ≤31, sin apóstrofos en los bordes, inicio no-fórmula y únicos (sin distinguir mayúsculas). */
export function sanitizeSheetNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((raw) => {
    let n = raw.replace(INVALID_XML, '').replace(/[[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').trim();
    n = n.replace(/^'+|'+$/g, '');
    if (/^[=+\-@]/.test(n)) n = `_${n}`;
    n = n.slice(0, 31).replace(/'+$/g, '').trim();
    if (n === '' || n.toLowerCase() === 'history') n = 'Hoja';
    let name = n;
    for (let k = 2; used.has(name.toLowerCase()); k++) {
      const suffix = ` (${k})`;
      name = n.slice(0, 31 - suffix.length) + suffix;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

function textCell(ref: string, value: string, style = 0): string {
  const s = style ? ` s="${style}"` : '';
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(escapeFormula(value))}</t></is></c>`;
}

function numberCell(ref: string, value: number, kind: 'money' | 'int'): string {
  if (!Number.isFinite(value)) return '';
  if (kind === 'int') return `<c r="${ref}"><v>${Math.trunc(value)}</v></c>`;
  const cents = Math.round(value);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dec = `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  return `<c r="${ref}" s="${STYLE_MONEY}"><v>${dec}</v></c>`;
}

function rowXml(n: number, columns: readonly XlsxColumn[], values: readonly XlsxCell[]): string {
  let cells = '';
  for (let i = 0; i < columns.length; i++) {
    const v = values[i];
    if (v === null || v === undefined || v === '') continue;
    const ref = `${colName(i)}${n}`;
    const kind = columns[i]?.kind ?? 'text';
    if (typeof v === 'number' && kind !== 'text') cells += numberCell(ref, v, kind);
    else cells += textCell(ref, String(v));
  }
  return `<row r="${n}">${cells}</row>`;
}

const part = (xml: string) => `${XML}${xml}`;

function write(stream: PassThrough, chunk: string): Promise<void> | void {
  if (!stream.write(chunk) && !stream.destroyed) {
    return new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        stream.off('error', onErr);
        stream.off('close', onClose);
        resolve();
      };
      const onErr = (e: Error) => {
        stream.off('drain', onDrain);
        reject(e);
      };
      const onClose = () => {
        stream.off('drain', onDrain);
        resolve();
      };
      stream.once('drain', onDrain);
      stream.once('error', onErr);
      stream.once('close', onClose);
    });
  }
}

async function produceSheet(stream: PassThrough, sheet: XlsxSheet): Promise<void> {
  const cols = sheet.columns;
  const colsXml = cols
    .map((c, i) => (c.width ? `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>` : ''))
    .join('');
  let buf =
    `${XML}<worksheet xmlns="${NS}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>${colsXml ? `<cols>${colsXml}</cols>` : ''}<sheetData>` +
    `<row r="1">${cols.map((c, i) => textCell(`${colName(i)}1`, c.header, STYLE_BOLD)).join('')}</row>`;
  let n = 1;
  for await (const values of sheet.rows as AsyncIterable<XlsxCell[]>) {
    n++;
    buf += rowXml(n, cols, values);
    if (buf.length >= FLUSH_BYTES) {
      const w = write(stream, buf);
      buf = '';
      if (w) await w;
    }
  }
  buf += '</sheetData></worksheet>';
  stream.end(buf);
}

/**
 * Escribe un libro xlsx a un `Writable` o a una ruta. Las hojas se generan en orden y las filas
 * llegan por iterable (async o sync). Resuelve con los bytes escritos.
 */
export async function writeXlsx(out: Writable | string, sheets: readonly XlsxSheet[]): Promise<{ bytes: number }> {
  if (sheets.length === 0) throw new Error('writeXlsx: se necesita al menos una hoja');
  const names = sanitizeSheetNames(sheets.map((s) => s.name));
  const N = sheets.length;
  const seq = (f: (i: number) => string) => Array.from({ length: N }, (_, i) => f(i + 1)).join('');

  const parts: [string, string][] = [
    [
      '[Content_Types].xml',
      part(
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
          seq((i) => `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`) +
          `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
      ),
    ],
    [
      '_rels/.rels',
      part(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="${REL}/extended-properties" Target="docProps/app.xml"/></Relationships>`,
      ),
    ],
    [
      'docProps/core.xml',
      part(
        `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>CuadreFlow</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${FIXED_ISO}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${FIXED_ISO}</dcterms:modified></cp:coreProperties>`,
      ),
    ],
    [
      'docProps/app.xml',
      part(`<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>CuadreFlow</Application></Properties>`),
    ],
    [
      'xl/workbook.xml',
      part(
        `<workbook xmlns="${NS}" xmlns:r="${REL}"><workbookPr/><bookViews><workbookView/></bookViews><sheets>` +
          names.map((nm, i) => `<sheet name="${xmlEscape(nm)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
          `</sheets></workbook>`,
      ),
    ],
    [
      'xl/_rels/workbook.xml.rels',
      part(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          seq((i) => `<Relationship Id="rId${i}" Type="${REL}/worksheet" Target="worksheets/sheet${i}.xml"/>`) +
          `<Relationship Id="rId${N + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
      ),
    ],
    [
      'xl/styles.xml',
      part(
        `<styleSheet xmlns="${NS}"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`,
      ),
    ],
  ];

  const zip = new yazl.ZipFile();
  const mtime = new Date(2026, 0, 1, 0, 0, 0);
  const opts = { mtime, forceDosTimestamp: true, compress: true } as const;
  for (const [name, content] of parts) zip.addBuffer(Buffer.from(content, 'utf8'), name, opts);
  const streams = sheets.map((_, i) => {
    const s = new PassThrough();
    zip.addReadStream(s, `xl/worksheets/sheet${i + 1}.xml`, opts);
    return s;
  });
  zip.end();

  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  const sink: Writable = typeof out === 'string' ? createWriteStream(out, { mode: 0o600 }) : out;

  const fail = (err: unknown) => {
    const e = err instanceof Error ? err : new Error(String(err));
    for (const s of streams) s.destroy(e);
    (zip.outputStream as unknown as Readable).destroy(e);
  };
  const produce = (async () => {
    for (const [i, stream] of streams.entries()) {
      const sheet = sheets[i];
      if (sheet) await produceSheet(stream, sheet);
    }
  })().catch((e: unknown) => {
    fail(e);
    throw e;
  });
  const piped = pipeline(zip.outputStream, counter, sink);
  const results = await Promise.allSettled([produce, piped]);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  return { bytes };
}
