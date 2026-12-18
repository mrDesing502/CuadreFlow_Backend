import { z } from 'zod';
import { objectIdSchema } from '../../lib/http/schemas.js';
import { SOURCES } from '../templates/templates.model.js';

/** Campos del multipart de POST /imports. Período por ID o por clave "YYYY-MM" (exactamente uno). */
export const createImportBody = z
  .object({
    source: z.enum(SOURCES),
    templateId: objectIdSchema,
    periodId: objectIdSchema.optional(),
    periodKey: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Formato YYYY-MM')
      .refine((k) => {
        const y = Number(k.slice(0, 4));
        return y >= 2000 && y <= 2100;
      }, 'Año fuera de rango')
      .optional(),
  })
  .strict()
  .refine((b) => (b.periodId === undefined) !== (b.periodKey === undefined), {
    message: 'Indica periodId o periodKey (solo uno)',
    path: ['periodId'],
  });
export type CreateImportBody = z.infer<typeof createImportBody>;

export const previewQuery = z.object({ templateId: objectIdSchema.optional() }).strict();
export type PreviewQuery = z.infer<typeof previewQuery>;
