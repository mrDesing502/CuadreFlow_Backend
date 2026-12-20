import { z } from 'zod';
import { ALERT_TYPES, SEVERITIES } from '../../engine/types.js';

/** GET /reconciliations/:id/alerts: solo alertas abiertas de la corrida activa. */
export const listAlertsQuery = z
  .object({
    type: z.enum(ALERT_TYPES).optional(),
    severity: z.enum(SEVERITIES).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(200).optional(),
  })
  .strict();
export type ListAlertsQuery = z.infer<typeof listAlertsQuery>;

/** Contenido del cursor: último (severityRank, _id) de la página. */
export const alertCursor = z.object({ r: z.number().int().min(1).max(4), i: z.string().regex(/^[a-f0-9]{24}$/) }).strict();
