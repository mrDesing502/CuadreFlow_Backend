import { deflateSync } from 'node:zlib';

/**
 * Escritor PDF 1.4 mínimo, puro y sin dependencias (resumen de conciliación).
 * Helvetica / Helvetica-Bold estándar con WinAnsiEncoding, A4, márgenes 50.
 */

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 50;
const CONTENT_W = PAGE_W - MARGIN * 2;
const BOTTOM = MARGIN;

type Font = 'F1' | 'F2';

// Anchos AFM (1/1000 em) de los códigos WinAnsi 32..255. [desde, hasta, ancho] (hasta inclusive).
type Run = readonly [number, number, number];

const REGULAR_RUNS: readonly Run[] = [
  [32, 32, 278], [33, 33, 278], [34, 34, 355], [35, 36, 556], [37, 37, 889], [38, 38, 667], [39, 39, 191],
  [40, 41, 333], [42, 42, 389], [43, 43, 584], [44, 44, 278], [45, 45, 333], [46, 47, 278], [48, 57, 556],
  [58, 59, 278], [60, 62, 584], [63, 63, 556], [64, 64, 1015], [65, 66, 667], [67, 68, 722], [69, 69, 667],
  [70, 70, 611], [71, 72, 778], [73, 73, 278], [74, 74, 500], [75, 75, 667], [76, 76, 556],
  [77, 77, 833], [78, 78, 722], [79, 79, 778], [80, 80, 667], [81, 81, 778], [82, 82, 722], [83, 83, 667],
  [84, 84, 611], [85, 85, 722], [86, 86, 667], [87, 87, 944], [88, 89, 667], [90, 90, 611], [91, 93, 278],
  [94, 94, 469], [95, 95, 556], [96, 96, 333], [97, 98, 556], [99, 99, 500], [100, 101, 556], [102, 102, 278],
  [103, 104, 556], [105, 106, 222], [107, 107, 500], [108, 108, 222], [109, 109, 833], [110, 113, 556],
  [114, 114, 333], [115, 115, 500], [116, 116, 278], [117, 117, 556], [118, 118, 500], [119, 119, 722],
  [120, 122, 500], [123, 123, 334], [124, 124, 260], [125, 125, 334], [126, 126, 584], [127, 127, 350],
  [128, 128, 556], [129, 129, 350], [130, 130, 222], [131, 131, 556], [132, 132, 333], [133, 133, 1000],
  [134, 135, 556], [136, 136, 333], [137, 137, 1000], [138, 138, 667], [139, 139, 333], [140, 140, 1000],
  [141, 141, 350], [142, 142, 611], [143, 144, 350], [145, 146, 222], [147, 148, 333], [149, 149, 350],
  [150, 150, 556], [151, 151, 1000], [152, 152, 333], [153, 153, 1000], [154, 154, 500], [155, 155, 333],
  [156, 156, 944], [157, 157, 350], [158, 158, 500], [159, 159, 667], [160, 160, 278], [161, 161, 333],
  [162, 165, 556], [166, 166, 260], [167, 167, 556], [168, 168, 333], [169, 169, 737], [170, 170, 370],
  [171, 171, 556], [172, 172, 584], [173, 173, 333], [174, 174, 737], [175, 175, 333], [176, 176, 400],
  [177, 177, 584], [178, 179, 333], [180, 180, 333], [181, 181, 556], [182, 182, 537], [183, 183, 278],
  [184, 184, 333], [185, 185, 333], [186, 186, 365], [187, 187, 556], [188, 190, 834], [191, 191, 611],
  [192, 197, 667], [198, 198, 1000], [199, 199, 722], [200, 203, 667], [204, 207, 278], [208, 209, 722],
  [210, 214, 778], [215, 215, 584], [216, 216, 778], [217, 220, 722], [221, 222, 667], [223, 223, 611],
  [224, 229, 556], [230, 230, 889], [231, 231, 500], [232, 235, 556], [236, 239, 278], [240, 246, 556],
  [247, 247, 584], [248, 248, 611], [249, 252, 556], [253, 253, 500], [254, 254, 556], [255, 255, 500],
];

const BOLD_RUNS: readonly Run[] = [
  [32, 32, 278], [33, 33, 333], [34, 34, 474], [35, 36, 556], [37, 37, 889], [38, 38, 722], [39, 39, 238],
  [40, 41, 333], [42, 42, 389], [43, 43, 584], [44, 44, 278], [45, 45, 333], [46, 47, 278], [48, 57, 556],
  [58, 59, 333], [60, 62, 584], [63, 63, 611], [64, 64, 975], [65, 68, 722], [69, 69, 667], [70, 70, 611],
  [71, 72, 778], [73, 73, 278], [74, 74, 556], [75, 75, 722], [76, 76, 611], [77, 77, 833],
  [78, 78, 722], [79, 79, 778], [80, 80, 667], [81, 81, 778], [82, 82, 722], [83, 83, 667], [84, 84, 611],
  [85, 85, 722], [86, 86, 667], [87, 87, 944], [88, 89, 667], [90, 90, 611], [91, 91, 333], [92, 92, 278],
  [93, 93, 333], [94, 94, 584], [95, 95, 556], [96, 96, 333], [97, 97, 556], [98, 98, 611], [99, 99, 556],
  [100, 100, 611], [101, 101, 556], [102, 102, 333], [103, 104, 611], [105, 106, 278], [107, 107, 556],
  [108, 108, 278], [109, 109, 889], [110, 113, 611], [114, 114, 389], [115, 115, 556], [116, 116, 333],
  [117, 117, 611], [118, 118, 556], [119, 119, 778], [120, 121, 556], [122, 122, 500], [123, 123, 389],
  [124, 124, 280], [125, 125, 389], [126, 126, 584], [127, 127, 350], [128, 128, 556], [129, 129, 350],
  [130, 130, 278], [131, 131, 556], [132, 132, 500], [133, 133, 1000], [134, 135, 556], [136, 136, 333],
  [137, 137, 1000], [138, 138, 667], [139, 139, 333], [140, 140, 1000], [141, 141, 350], [142, 142, 611],
  [143, 144, 350], [145, 146, 278], [147, 148, 500], [149, 149, 350], [150, 150, 556], [151, 151, 1000],
  [152, 152, 333], [153, 153, 1000], [154, 154, 556], [155, 155, 333], [156, 156, 944], [157, 157, 350],
  [158, 158, 500], [159, 159, 667], [160, 160, 278], [161, 161, 333], [162, 165, 556], [166, 166, 280],
  [167, 167, 556], [168, 168, 333], [169, 169, 737], [170, 170, 370], [171, 171, 556], [172, 172, 584],
  [173, 173, 333], [174, 174, 737], [175, 175, 333], [176, 176, 400], [177, 177, 584], [178, 180, 333],
  [181, 181, 611], [182, 182, 556], [183, 183, 278], [184, 185, 333], [186, 186, 365], [187, 187, 556],
  [188, 190, 834], [191, 191, 611], [192, 197, 722], [198, 198, 1000], [199, 199, 722], [200, 203, 667],
  [204, 207, 278], [208, 209, 722], [210, 214, 778], [215, 215, 584], [216, 216, 778], [217, 220, 722],
  [221, 222, 667], [223, 223, 611], [224, 229, 556], [230, 230, 889], [231, 231, 556], [232, 235, 556],
  [236, 239, 278], [240, 246, 611], [247, 247, 584], [248, 248, 611], [249, 252, 611], [253, 253, 556],
  [254, 254, 611], [255, 255, 556],
];

function buildWidths(runs: readonly Run[]): number[] {
  const w = new Array<number>(256).fill(0);
  for (const [from, to, width] of runs) {
    for (let c = from; c <= to; c++) w[c] = width;
  }
  return w;
}

const WIDTHS: Record<Font, number[]> = { F1: buildWidths(REGULAR_RUNS), F2: buildWidths(BOLD_RUNS) };

// Unicode -> WinAnsi para 0x80..0x9F (el resto 0x20..0x7E y 0xA0..0xFF coincide con Latin-1).
const WIN_SPECIAL = new Map<number, number>([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85], [0x2020, 0x86],
  [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
  [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95],
  [0x2013, 0x96], [0x2014, 0x97], [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
  [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f],
]);

/** Texto Unicode -> arreglo de códigos WinAnsi (sin controles; lo no representable pasa a `?`). */
export function toWinAnsi(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 63;
    if (cp < 0x20 || cp === 0x7f) continue; // controles
    if (cp <= 0x7e || (cp >= 0xa0 && cp <= 0xff)) out.push(cp);
    else out.push(WIN_SPECIAL.get(cp) ?? 63);
  }
  return out;
}

function textWidth(codes: number[], font: Font, size: number): number {
  const w = WIDTHS[font];
  let sum = 0;
  for (const c of codes) sum += w[c] ?? 0;
  return (sum * size) / 1000;
}

/** Literal string PDF con `( ) \` escapados; los bytes >= 0x80 van en octal (salida ASCII pura). */
function pdfString(codes: number[]): string {
  let s = '(';
  for (const c of codes) {
    if (c === 0x28 || c === 0x29 || c === 0x5c) s += `\\${String.fromCharCode(c)}`;
    else if (c >= 0x80) s += `\\${c.toString(8).padStart(3, '0')}`;
    else s += String.fromCharCode(c);
  }
  return `${s})`;
}

function num(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

export interface PdfColumn {
  header: string;
  align: 'left' | 'right';
  /** Ancho en puntos. */
  width: number;
}

export interface PdfOptions {
  /** Fecha de creación (se escribe en /Info); omítela para no incluirla. */
  creationDate?: Date;
  /** Texto del pie junto a "Página N de M" (opcional). */
  footerLabel?: string;
}

function pdfDate(d: Date): string {
  const p = (n: number, l = 2): string => String(n).padStart(l, '0');
  return `D:${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

export class PdfDocument {
  private readonly pages: string[][] = [[]];
  private y = PAGE_H - MARGIN; // cursor (coordenada PDF, de arriba hacia abajo)

  constructor(private readonly options: PdfOptions = {}) {}

  private get page(): string[] {
    return this.pages[this.pages.length - 1] as string[];
  }

  private newPage(): void {
    this.pages.push([]);
    this.y = PAGE_H - MARGIN;
  }

  private ensure(height: number): boolean {
    if (this.y - height < BOTTOM) {
      this.newPage();
      return true;
    }
    return false;
  }

  private text(codes: number[], font: Font, size: number, x: number, baseline: number): void {
    if (codes.length === 0) return;
    this.page.push(`BT /${font} ${size} Tf ${num(x)} ${num(baseline)} Td ${pdfString(codes)} Tj ET`);
  }

  private line(x1: number, x2: number, y: number, width = 0.5): void {
    this.page.push(`${width} w ${num(x1)} ${num(y)} m ${num(x2)} ${num(y)} l S`);
  }

  private wrap(text: string, font: Font, size: number, maxWidth: number): number[][] {
    const lines: number[][] = [];
    for (const raw of text.split(/\r\n|\r|\n/)) {
      let current: number[] = [];
      const flush = (): void => {
        lines.push(current);
        current = [];
      };
      for (const word of raw.split(' ')) {
        const codes = toWinAnsi(word);
        if (codes.length === 0 && word !== '') continue;
        const withSpace = current.length === 0 ? codes : [...current, 32, ...codes];
        if (textWidth(withSpace, font, size) <= maxWidth) {
          current = withSpace;
          continue;
        }
        if (current.length > 0) flush();
        // palabra más larga que la línea: partir por caracteres
        let chunk: number[] = [];
        for (const c of codes) {
          if (chunk.length > 0 && textWidth([...chunk, c], font, size) > maxWidth) {
            lines.push(chunk);
            chunk = [];
          }
          chunk.push(c);
        }
        current = chunk;
      }
      flush();
    }
    return lines;
  }

  private block(text: string, font: Font, size: number, before: number, after: number): this {
    const leading = size * 1.3;
    const lines = this.wrap(text, font, size, CONTENT_W);
    this.y -= before;
    for (const l of lines) {
      this.ensure(leading);
      this.y -= leading;
      this.text(l, font, size, MARGIN, this.y + (leading - size) * 0.7);
    }
    this.y -= after;
    return this;
  }

  title(text: string): this {
    return this.block(text, 'F2', 18, 0, 8);
  }

  heading(text: string): this {
    return this.block(text, 'F2', 13, 10, 4);
  }

  paragraph(text: string): this {
    return this.block(text, 'F1', 10, 0, 6);
  }

  spacer(height = 12): this {
    this.y -= height;
    return this;
  }

  table(columns: PdfColumn[], rows: string[][]): this {
    const size = 9;
    const rowH = 14;
    const pad = 3;
    const total = columns.reduce((a, c) => a + c.width, 0);
    const scale = total > CONTENT_W ? CONTENT_W / total : 1;
    const xs: number[] = [];
    let acc = MARGIN;
    for (const c of columns) {
      xs.push(acc);
      acc += c.width * scale;
    }

    const cell = (value: string, i: number, font: Font, baseline: number): void => {
      const col = columns[i];
      if (!col) return;
      const avail = col.width * scale - pad * 2;
      let codes = toWinAnsi(value);
      if (textWidth(codes, font, size) > avail) {
        const dots = [46, 46, 46];
        while (codes.length > 0 && textWidth([...codes, ...dots], font, size) > avail) codes.pop();
        codes = [...codes, ...dots];
      }
      const x0 = xs[i] as number;
      const x =
        col.align === 'right' ? x0 + col.width * scale - pad - textWidth(codes, font, size) : x0 + pad;
      this.text(codes, font, size, x, baseline);
    };

    const header = (): void => {
      this.y -= rowH;
      const base = this.y + 4;
      columns.forEach((c, i) => cell(c.header, i, 'F2', base));
      this.line(MARGIN, MARGIN + total * scale, this.y + 1, 0.8);
    };

    this.ensure(rowH * 3);
    header();
    for (const row of rows) {
      if (this.ensure(rowH)) header();
      this.y -= rowH;
      const base = this.y + 4;
      columns.forEach((_c, i) => cell(row[i] ?? '', i, 'F1', base));
    }
    this.y -= 6;
    return this;
  }

  toBuffer(): Buffer {
    const parts: Buffer[] = [];
    let offset = 0;
    const push = (b: Buffer | string): void => {
      const buf = typeof b === 'string' ? Buffer.from(b, 'latin1') : b;
      parts.push(buf);
      offset += buf.length;
    };
    const offsets: number[] = [0];
    const obj = (n: number, body: Buffer | string): void => {
      offsets[n] = offset;
      push(`${n} 0 obj\n`);
      push(body);
      push('\nendobj\n');
    };

    const nPages = this.pages.length;
    // 1 Catalog, 2 Pages, 3 F1, 4 F2, 5 Info, luego (página, contenido) por página.
    const pageObj = (i: number): number => 6 + i * 2;
    const label = this.options.footerLabel ? `${this.options.footerLabel}   ` : '';

    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(
      2,
      `<< /Type /Pages /Count ${nPages} /Kids [${this.pages.map((_p, i) => `${pageObj(i)} 0 R`).join(' ')}] >>`,
    );
    obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    obj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const date = this.options.creationDate ? ` /CreationDate (${pdfDate(this.options.creationDate)})` : '';
    obj(5, `<< /Producer (CuadreFlow)${date} >>`);

    this.pages.forEach((ops, i) => {
      const footer = toWinAnsi(`${label}Página ${i + 1} de ${nPages}`);
      const w = textWidth(footer, 'F1', 8);
      const content = [
        ...ops,
        `BT /F1 8 Tf ${num(PAGE_W - MARGIN - w)} 30 Td ${pdfString(footer)} Tj ET`,
      ].join('\n');
      const stream = deflateSync(Buffer.from(content, 'latin1'));
      obj(
        pageObj(i),
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageObj(i) + 1} 0 R >>`,
      );
      obj(
        pageObj(i) + 1,
        Buffer.concat([
          Buffer.from(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
          stream,
          Buffer.from('\nendstream', 'latin1'),
        ]),
      );
    });

    const size = 6 + nPages * 2;
    const xrefPos = offset;
    let xref = `xref\n0 ${size}\n0000000000 65535 f \n`;
    for (let n = 1; n < size; n++) xref += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
    push(xref);
    push(`trailer\n<< /Size ${size} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
    return Buffer.concat(parts);
  }
}
