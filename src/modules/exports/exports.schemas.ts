import { z } from 'zod';
import { EXPORT_FORMATS } from './exports.model.js';

export const createExportBody = z.object({ format: z.enum(EXPORT_FORMATS) }).strict();
export type CreateExportBody = z.infer<typeof createExportBody>;
