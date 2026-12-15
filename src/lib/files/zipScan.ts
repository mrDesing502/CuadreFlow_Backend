import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { DataError } from './errors.js';

/** Límites del pre-scan (04: total ≤150 MB, ratio ≤100, ≤50 entradas). */
export const ZIP_LIMITS = {
  maxEntries: 50,
  maxTotalUncompressed: 150 * 1024 * 1024,
  maxRatio: 100,
  /** El ratio solo se evalúa en entradas grandes: un XML de 2 KB puede comprimir muchísimo sin riesgo. */
  ratioMinBytes: 1024 * 1024,
  xmlHeadBytes: 2048,
};

const MACRO_PATTERNS = [/vbaProject\.bin$/i, /^xl\/macrosheets\//i, /^xl\/activeX\//i, /\.(bin|exe|dll|vbs|js)$/i];

/** Lee todo el directorio central (sin descomprimir nada) con tope de entradas. */
export async function readCentralDirectory(zip: ZipFile, maxEntries = ZIP_LIMITS.maxEntries): Promise<Entry[]> {
  if (zip.entryCount > maxEntries) {
    throw new DataError('ZIP_LIMIT', 'El archivo comprimido tiene demasiadas partes');
  }
  return new Promise<Entry[]>((resolve, reject) => {
    const entries: Entry[] = [];
    zip.on('entry', (e: Entry) => {
      entries.push(e);
      zip.readEntry();
    });
    zip.once('end', () => resolve(entries));
    zip.once('error', reject);
    zip.readEntry();
  });
}

/** Primeros `max` bytes descomprimidos de una entrada (destruye el stream al llegar). */
export async function readEntryHead(zip: ZipFile, entry: Entry, max: number): Promise<Buffer> {
  const stream = await zip.openReadStreamPromise(entry);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= max) break;
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks).subarray(0, max);
}

/**
 * Pre-scan anti zip-bomb y anti macros de un .xlsx ANTES de parsearlo (04, requisito 6):
 * se lee el directorio central (fuente de verdad única) y la cabecera de cada parte XML.
 */
export async function prescanXlsx(path: string): Promise<void> {
  let zip: ZipFile;
  try {
    zip = await yauzl.openPromise(path, { lazyEntries: true, autoClose: false, strictFileNames: true });
  } catch {
    throw new DataError('UNSUPPORTED_FILE', 'El archivo no es un .xlsx válido');
  }
  try {
    let entries: Entry[];
    try {
      entries = await readCentralDirectory(zip);
    } catch (err) {
      if (err instanceof DataError) throw err;
      throw new DataError('UNSUPPORTED_FILE', 'El archivo no es un .xlsx válido');
    }
    const names = new Set<string>();
    let total = 0;
    for (const e of entries) {
      if (names.has(e.fileName)) throw new DataError('UNSUPPORTED_FILE', 'El .xlsx tiene partes duplicadas');
      names.add(e.fileName);
      if (e.isEncrypted()) throw new DataError('UNSUPPORTED_FILE', 'El .xlsx está cifrado');
      if (MACRO_PATTERNS.some((re) => re.test(e.fileName))) {
        throw new DataError('UNSUPPORTED_FILE', 'No se aceptan libros con macros o binarios');
      }
      total += e.uncompressedSize;
      if (total > ZIP_LIMITS.maxTotalUncompressed) {
        throw new DataError('ZIP_LIMIT', 'El .xlsx descomprimido supera el tamaño permitido');
      }
      if (
        e.uncompressedSize > ZIP_LIMITS.ratioMinBytes &&
        e.uncompressedSize / Math.max(e.compressedSize, 1) > ZIP_LIMITS.maxRatio
      ) {
        throw new DataError('ZIP_LIMIT', 'El .xlsx tiene una tasa de compresión sospechosa');
      }
    }
    if (!names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) {
      throw new DataError('UNSUPPORTED_FILE', 'El archivo no es un libro .xlsx');
    }
    for (const e of entries) {
      if (!/\.(xml|rels)$/i.test(e.fileName)) continue;
      const max = e.fileName === '[Content_Types].xml' ? 64 * 1024 : ZIP_LIMITS.xmlHeadBytes;
      const head = (await readEntryHead(zip, e, max)).toString('utf8');
      // XXE: ninguna parte puede declarar DOCTYPE/ENTITY (el parser tampoco las resuelve).
      if (/<!DOCTYPE|<!ENTITY/i.test(head)) throw new DataError('UNSUPPORTED_FILE', 'El .xlsx contiene declaraciones no permitidas');
      if (e.fileName === '[Content_Types].xml' && /macroEnabled/i.test(head)) {
        throw new DataError('UNSUPPORTED_FILE', 'No se aceptan libros con macros');
      }
    }
  } finally {
    zip.close();
  }
}
