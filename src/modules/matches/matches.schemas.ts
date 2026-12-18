import { z } from 'zod';
import { objectIdSchema } from '../../lib/http/schemas.js';
import { MATCH_PASSES, MATCH_STATUSES } from './matches.model.js';

/** GET /reconciliations/:id/matches (01 §API Matches). */
export const listMatchesQuery = z
  .object({
    status: z.enum(MATCH_STATUSES).optional(),
    pass: z.enum(MATCH_PASSES).optional(),
    minScore: z.coerce.number().min(0).max(100).optional(),
    maxScore: z.coerce.number().min(0).max(100).optional(),
    sort: z.enum(['score', '-score']).default('score'),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(200).optional(),
  })
  .strict();
export type ListMatchesQuery = z.infer<typeof listMatchesQuery>;

/** Contenido del cursor: último (score, _id) de la página. */
export const matchCursor = z.object({ s: z.number().min(0).max(100), i: z.string().regex(/^[a-f0-9]{24}$/) }).strict();

const txIdList = z.array(objectIdSchema).min(1).max(5);

/** PATCH /matches/:id: unión discriminada por `action` (01 §API Matches). */
export const patchMatchBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('confirm'), version: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal('reject'), reason: z.string().trim().min(1).max(300).optional(), version: z.number().int().min(0) }).strict(),
  z
    .object({ action: z.literal('rematch'), bankTxIds: txIdList, salesTxIds: txIdList, version: z.number().int().min(0) })
    .strict(),
]);
export type PatchMatchBody = z.infer<typeof patchMatchBody>;

/** POST /reconciliations/:id/matches: emparejamiento manual de pendientes. */
export const manualMatchBody = z
  .object({ bankTxIds: txIdList, salesTxIds: txIdList, note: z.string().trim().min(1).max(300).optional() })
  .strict();
export type ManualMatchBody = z.infer<typeof manualMatchBody>;
