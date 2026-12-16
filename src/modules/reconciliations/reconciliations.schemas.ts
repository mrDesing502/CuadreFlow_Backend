import { z } from 'zod';
import { objectIdSchema } from '../../lib/http/schemas.js';

/**
 * POST /reconciliations (01 §3.4). Sin listas de imports se toman todos los imports `done` del
 * período (foto fija al encolar). Con listas, cada ID debe ser un import `done` del período y
 * del origen indicado.
 */
export const createReconciliationBody = z
  .object({
    periodId: objectIdSchema,
    bankImportIds: z.array(objectIdSchema).min(1).max(50).optional(),
    salesImportIds: z.array(objectIdSchema).min(1).max(50).optional(),
  })
  .strict();
export type CreateReconciliationBody = z.infer<typeof createReconciliationBody>;

/** POST /reconciliations/:id/rerun no lleva cuerpo. */
export const rerunBody = z.object({}).strict();
