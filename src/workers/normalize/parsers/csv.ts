import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { parse } from 'csv-parse';
import { DataError } from '../../../lib/files/errors.js';
import { DEFAULT_LIMITS, type ParserLimits, type RawRow } from './types.js';

export type CsvDelimiter = ',' | ';' | '\t' | '|';
const CANDIDATES: CsvDelimiter[] = [',', ';', '\t', '|'];

/** Elige el delimitador más consistente en las primeras líneas (fuera de comillas). */
export function detectDelimiter(sample: string): CsvDelimiter {
  const lines = sample.split(/\r?\n/).filter((l) => l.trim() !== '').slice(0, 30);
  let best: CsvDelimiter = ',';
  let bestScore = -1;
  for (const d of CANDIDATES) {
    const counts = lines.map((line) => {
      let n = 0;
      let quoted = false;
      for (const ch of line) {
        if (ch === '"') quoted = !quoted;
        else if (ch === d && !quoted) n++;
      }
      return n;
    });
    const freq = new Map<number, number>();
    for (const c of counts) if (c > 0) freq.set(c, (freq.get(c) ?? 0) + 1);
    let modeCount = 0;
    let mode = 0;
    for (const [c, f] of freq) if (f > modeCount || (f === modeCount && c > mode)) [mode, modeCount] = [c, f];
    const score = modeCount * 1000 + mode;
    if (modeCount > 0 && score > bestScore) [best, bestScore] = [d, score];
  }
  return best;
}

async function readHead(path: string, bytes = 16 * 1024): Promise<Buffer> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * CSV por streams con contrapresión (`for await`). Topes: tamaño de registro, columnas y
 * largo de celda. Las fórmulas (`=HYPERLINK(...)`) se leen como texto: nunca se evalúan.
 */
export async function* readCsvRows(
  path: string,
  opts: { encoding: 'utf8' | 'latin1'; delimiter?: CsvDelimiter; limits?: ParserLimits },
): AsyncGenerator<RawRow> {
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const delimiter = opts.delimiter ?? detectDelimiter((await readHead(path)).toString(opts.encoding));
  const parser = parse({
    bom: true,
    delimiter,
    encoding: opts.encoding,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    max_record_size: limits.maxRecordBytes,
    info: true,
  });
  const source = createReadStream(path, { highWaterMark: 64 * 1024 });
  source.on('error', (err) => parser.destroy(err));
  source.pipe(parser);
  try {
    for await (const item of parser as AsyncIterable<{ record: string[]; info: { lines: number } }>) {
      const cells = item.record;
      let last = cells.length;
      while (last > 0 && (cells[last - 1] ?? '').trim() === '') last--;
      if (last > limits.maxCols) throw new DataError('FILE_LIMIT', `El archivo tiene más de ${limits.maxCols} columnas`);
      yield {
        rowNo: item.info.lines,
        cells: cells.slice(0, last).map((c) => (c.length > limits.maxCellChars ? c.slice(0, limits.maxCellChars) : c)),
      };
    }
  } catch (err) {
    if (err instanceof DataError) throw err;
    const code = (err as { code?: string }).code ?? '';
    if (code === 'CSV_MAX_RECORD_SIZE') {
      throw new DataError('FILE_LIMIT', 'Una fila del archivo supera el tamaño máximo permitido');
    }
    if (code.startsWith('CSV_')) throw new DataError('UNSUPPORTED_FILE', 'El CSV está mal formado');
    throw err;
  } finally {
    source.destroy();
    parser.destroy();
  }
}
