import { hash16 } from './hash.js';

/** Encabezado comparable: minúsculas, sin tildes, solo [a-z0-9] y espacios simples. */
export function normalizeHeader(raw: string): string {
  return raw
    .slice(0, 128)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Huella de los encabezados (02 §1.2) para autodetectar la plantilla. Ignora vacíos al final. */
export function headerFingerprint(headers: readonly string[]): Buffer {
  const norm = headers.map(normalizeHeader);
  while (norm.length > 0 && norm[norm.length - 1] === '') norm.pop();
  return hash16(...norm);
}

/**
 * Nombre original saneado: solo metadato, nunca se usa como ruta (04, path traversal).
 * Sin directorios, sin caracteres de control, sin "..", ≤ 255.
 */
export function sanitizeFileName(raw: string | undefined): string {
  const base = (raw ?? '').split(/[/\\]/).pop() ?? '';
  const clean = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\.{2,}/g, '.')
    .trim()
    .slice(0, 255);
  return clean.length > 0 && clean !== '.' ? clean : 'archivo';
}
