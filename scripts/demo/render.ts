import yazl from 'yazl';
import { dayToIso } from '../../src/lib/normalize/dates.js';
import type { BankRow, SaleRow } from './model.js';

/**
 * Serialización de los archivos demo. Deterministas byte a byte: sin fechas del sistema
 * (zip con mtime fijo y sin el campo de tiempo extendido, metadatos con fecha fija), orden de
 * entradas del zip estable y sin dependencias de locale (`toLocaleString` no se usa).
 */

/** Encabezados = plantillas de sistema "Banco genérico CSV — débito/crédito" y "Ventas genérico XLSX". */
export const BANK_HEADERS = ['Fecha', 'Descripción', 'Referencia', 'Débito', 'Crédito'] as const;
export const SALES_HEADERS = ['Fecha', 'Referencia', 'Descripción', 'Monto', 'Moneda'] as const;

/** Excel (sistema 1900): serial = días desde 1970 + 25569. */
export const EXCEL_EPOCH_OFFSET = 25569;

/** `dd/mm/aaaa` (formato de los extractos de GT). */
export function formatDateGt(day: number): string {
  const [y, m, d] = dayToIso(day).split('-');
  return `${d}/${m}/${y}`;
}

/** Centavos (≥ 0) → `Q1,234.50`. */
export function formatQ(cents: number): string {
  const abs = Math.abs(cents);
  const int = String(Math.trunc(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `Q${int}.${String(abs % 100).padStart(2, '0')}`;
}

/** Centavos → decimal exacto para una celda numérica (`1234.5` → "1234.50"). */
function decimal(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

const csvCell = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** banco.csv: UTF-8, `\n`, débito y crédito en columnas separadas. */
export function renderBankCsv(rows: readonly BankRow[]): Buffer {
  const lines: string[] = [BANK_HEADERS.join(',')];
  for (const r of rows) {
    const debit = r.amountCents < 0 ? formatQ(-r.amountCents) : '';
    const credit = r.amountCents > 0 ? formatQ(r.amountCents) : '';
    lines.push([formatDateGt(r.day), r.description, r.reference, debit, credit].map(csvCell).join(','));
  }
  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const COLS = ['A', 'B', 'C', 'D', 'E'];
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const FIXED_ISO = '2026-01-01T00:00:00Z';

/** ventas.xlsx: una hoja, fecha como serial de Excel con formato `dd/mm/yyyy`, monto numérico. */
export async function renderSalesXlsx(rows: readonly SaleRow[]): Promise<Buffer> {
  const shared: string[] = [];
  const index = new Map<string, number>();
  const s = (text: string) => {
    let i = index.get(text);
    if (i === undefined) {
      i = shared.length;
      shared.push(text);
      index.set(text, i);
    }
    return i;
  };
  const str = (col: number, row: number, text: string) => `<c r="${COLS[col]}${row}" t="s"><v>${s(text)}</v></c>`;

  const out: string[] = [];
  out.push(`<row r="1">${SALES_HEADERS.map((h, i) => str(i, 1, h)).join('')}</row>`);
  for (const r of rows) {
    const n = r.rowNo;
    out.push(
      `<row r="${n}"><c r="A${n}" s="1"><v>${r.day + EXCEL_EPOCH_OFFSET}</v></c>${str(1, n, r.reference)}${str(2, n, r.description)}` +
        `<c r="D${n}" s="2"><v>${decimal(r.amountCents)}</v></c>${str(4, n, r.currency)}</row>`,
    );
  }
  const lastRow = rows.length + 1;

  const parts: [string, string][] = [
    [
      '[Content_Types].xml',
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
    ],
    [
      '_rels/.rels',
      `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    ],
    [
      'docProps/core.xml',
      `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>Ventas demo CuadreFlow</dc:title><dc:creator>CuadreFlow demo</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${FIXED_ISO}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${FIXED_ISO}</dcterms:modified></cp:coreProperties>`,
    ],
    [
      'docProps/app.xml',
      `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>CuadreFlow demo</Application></Properties>`,
    ],
    [
      'xl/workbook.xml',
      `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr/><sheets><sheet name="Ventas" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      'xl/styles.xml',
      `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`,
    ],
    [
      'xl/worksheets/sheet1.xml',
      `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:E${lastRow}"/><sheetData>${out.join('')}</sheetData></worksheet>`,
    ],
    [
      'xl/sharedStrings.xml',
      `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${rows.length * 3 + SALES_HEADERS.length}" uniqueCount="${shared.length}">${shared.map((t) => `<si><t xml:space="preserve">${esc(t)}</t></si>`).join('')}</sst>`,
    ],
  ];

  const zip = new yazl.ZipFile();
  // Fecha local fija (yazl codifica la hora DOS en hora local) y sin el campo extendido de
  // tiempo Unix: así el zip es idéntico en cualquier máquina y zona horaria.
  const mtime = new Date(2026, 0, 1, 0, 0, 0);
  for (const [name, content] of parts) zip.addBuffer(Buffer.from(content, 'utf8'), name, { mtime, forceDosTimestamp: true, compress: true });
  zip.end();
  const chunks: Buffer[] = [];
  for await (const c of zip.outputStream as AsyncIterable<Buffer>) chunks.push(c);
  return Buffer.concat(chunks);
}
