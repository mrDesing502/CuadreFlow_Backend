import { z } from 'zod';
import { SOURCES } from '../templates/templates.model.js';

/** GET /reconciliations/:id/transactions: transacciones libres (sin match activo) de la corrida activa. */
export const listFreeTxQuery = z
  .object({
    source: z.enum(SOURCES),
    q: z.string().trim().min(1).max(80).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(200).optional(),
  })
  .strict();
export type ListFreeTxQuery = z.infer<typeof listFreeTxQuery>;

/** Contenido del cursor: último (day, _id) de la página. */
export const freeTxCursor = z.object({ d: z.number().int(), i: z.string().regex(/^[a-f0-9]{24}$/) }).strict();

/** `125`, `125.50`, `1,250.00`, `-1,250.5` → centavos absolutos; si no es monto, null. */
export function parseAmountQuery(q: string): number | null {
  const m = /^[-+]?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(q.trim());
  if (!m) return null;
  const whole = (m[1] ?? '').replaceAll(',', '');
  const cents = Number(whole) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0');
  return Number.isSafeInteger(cents) ? cents : null;
}
