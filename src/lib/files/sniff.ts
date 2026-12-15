import { open } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { DataError } from './errors.js';

export type SniffedFile = { type: 'xlsx' } | { type: 'csv'; encoding: 'utf8' | 'latin1' };

const SAMPLE_BYTES = 64 * 1024;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
/** Firmas binarias que jamás son un CSV (ejecutables, PDF, OLE/xls, imágenes, comprimidos). */
const BINARY_MAGICS = [
  Buffer.from('MZ'),
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), // Mach-O
  Buffer.from('%PDF'),
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), // OLE (xls, doc)
  Buffer.from([0x50, 0x4b]), // cualquier zip
  Buffer.from([0x1f, 0x8b]), // gzip
  Buffer.from([0x89, 0x50, 0x4e, 0x47]), // png
  Buffer.from([0xff, 0xd8, 0xff]), // jpg
  Buffer.from('Rar!'),
  Buffer.from([0x37, 0x7a, 0xbc, 0xaf]), // 7z
];

async function readSample(path: string): Promise<Buffer> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(SAMPLE_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SAMPLE_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Bytes de control que no aparecen en un CSV de texto (se permiten TAB, LF y CR). */
function hasControlBytes(buf: Buffer): boolean {
  for (const b of buf) {
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (b < 0x20 || b === 0x7f) return true;
  }
  return false;
}

/**
 * Verificación por magic bytes (04, requisito 6). La extensión declarada debe coincidir con el
 * contenido: xlsx = ZIP `PK\x03\x04`; csv = texto UTF-8/Latin-1 sin NUL ni bytes de control.
 */
export async function sniffFile(path: string, declared: 'csv' | 'xlsx'): Promise<SniffedFile> {
  const sample = await readSample(path);
  if (sample.length === 0) throw new DataError('UNSUPPORTED_FILE', 'El archivo está vacío');
  const isZip = sample.subarray(0, 4).equals(ZIP_MAGIC);

  if (declared === 'xlsx') {
    if (!isZip) throw new DataError('UNSUPPORTED_FILE', 'El archivo no es un .xlsx válido');
    return { type: 'xlsx' };
  }
  if (BINARY_MAGICS.some((m) => sample.subarray(0, m.length).equals(m))) {
    throw new DataError('UNSUPPORTED_FILE', 'El archivo no es un .csv de texto');
  }
  let text = sample;
  if (text[0] === 0xef && text[1] === 0xbb && text[2] === 0xbf) text = text.subarray(3); // BOM UTF-8
  if (hasControlBytes(text)) throw new DataError('UNSUPPORTED_FILE', 'El archivo no es un .csv de texto');
  // Si la muestra se cortó a mitad de un carácter multibyte, se ignoran hasta 3 bytes finales.
  const probe = sample.length === SAMPLE_BYTES ? text.subarray(0, Math.max(0, text.length - 3)) : text;
  return { type: 'csv', encoding: isUtf8(probe) ? 'utf8' : 'latin1' };
}
