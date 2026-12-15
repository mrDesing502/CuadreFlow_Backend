import { sniffFile } from '../../lib/files/sniff.js';
import { prescanXlsx } from '../../lib/files/zipScan.js';
import { DataError } from '../../lib/files/errors.js';
import { readCsvRows } from './parsers/csv.js';
import { readXlsxRows } from './parsers/xlsx.js';
import { DEFAULT_LIMITS, type ParserLimits, type RawRow } from './parsers/types.js';
import type { TemplateSnapshot } from './parsers/applyTemplate.js';

/**
 * Verifica el archivo (magic bytes + pre-scan del zip) y devuelve el iterador de filas crudas.
 * Lo usan el worker `normalize` y la vista previa del API.
 */
export async function openRows(
  path: string,
  tpl: Pick<TemplateSnapshot, 'fileType' | 'sheet' | 'parse'>,
  limits: ParserLimits = DEFAULT_LIMITS,
): Promise<AsyncGenerator<RawRow>> {
  const sniffed = await sniffFile(path, tpl.fileType);
  if (sniffed.type === 'xlsx') {
    await prescanXlsx(path);
    return readXlsxRows(path, { sheet: tpl.sheet ?? undefined, limits });
  }
  return readCsvRows(path, {
    encoding: tpl.parse.encoding ?? sniffed.encoding,
    delimiter: tpl.parse.delimiter ?? undefined,
    limits,
  });
}

export { DataError };
