import type { z } from 'zod';
import { Errors } from './errors.js';

/** Cursor opaco: base64url de un JSON pequeño. Se valida con el esquema de quien lo usa. */
export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor<T>(raw: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
  } catch {
    throw Errors.validation([{ path: 'cursor', message: 'Cursor no válido' }]);
  }
}
