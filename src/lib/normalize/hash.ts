import { createHash } from 'node:crypto';

/** Hash de 16 bytes (primeros 128 bits de SHA-256), 02 P7. Partes separadas por U+001F. */
export function hash16(...parts: (string | number)[]): Buffer {
  return createHash('sha256').update(parts.join('\u001f')).digest().subarray(0, 16);
}

export interface ContentKey {
  source: string;
  currency: string;
  day: number;
  amountCents: number;
  /** Referencia y descripción con normalización ligera (mayúsculas, sin tildes, espacios simples). */
  refKey: string;
  descKey: string;
}

/**
 * contentHash: identifica el *contenido* de la fila (marca duplicados sin rechazarlos).
 * rowHash = H(contentHash ‖ n), n = ocurrencia de ese contenido en el archivo: único y
 * determinista, así un reintento produce los mismos hashes (02 §1.5).
 */
export function contentHash(k: ContentKey): Buffer {
  return hash16(k.source, k.currency, k.day, k.amountCents, k.refKey, k.descKey);
}

export function rowHash(content: Buffer, occurrence: number): Buffer {
  return hash16(content.toString('hex'), occurrence);
}
