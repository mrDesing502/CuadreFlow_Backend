import { z } from 'zod';
import { objectIdSchema } from '../../lib/http/schemas.js';
import { SOURCES } from '../templates/templates.model.js';

/** Destino del import: período por ID o por clave "YYYY-MM" (exactamente uno). */
const importTargetShape = {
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
};
const onePeriod = (b: { periodId?: string | undefined; periodKey?: string | undefined }) =>
  (b.periodId === undefined) !== (b.periodKey === undefined);
const onePeriodIssue = { message: 'Indica periodId o periodKey (solo uno)', path: ['periodId'] };

/** Nombre original del archivo (solo para mostrar y por su extensión; nunca es la ruta). */
const fileName = z.string().trim().min(1).max(255);

/** Campos del multipart de POST /imports. */
export const createImportBody = z.object(importTargetShape).strict().refine(onePeriod, onePeriodIssue);
export type CreateImportBody = z.infer<typeof createImportBody>;

export const previewQuery = z.object({ templateId: objectIdSchema.optional() }).strict();
export type PreviewQuery = z.infer<typeof previewQuery>;

/** POST /imports/direct/token: lo que el navegador declara antes de subir (se revisa otra vez al registrar). */
export const directTokenBody = z
  .object({
    ...importTargetShape,
    fileName,
    contentType: z.string().trim().toLowerCase().min(1).max(127),
    size: z.number().int().min(1),
  })
  .strict()
  .refine(onePeriod, onePeriodIssue);
export type DirectTokenBody = z.infer<typeof directTokenBody>;

/** POST /imports/direct: registra lo ya subido con el permiso de /direct/token. */
export const registerDirectBody = z
  .object({
    ...importTargetShape,
    fileName,
    pathname: z.string().min(1).max(200),
  })
  .strict()
  .refine(onePeriod, onePeriodIssue);
export type RegisterDirectBody = z.infer<typeof registerDirectBody>;
