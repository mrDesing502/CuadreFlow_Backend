import { z } from 'zod';

/** ObjectId en hexadecimal (24). Validado antes de tocar mongoose (04, requisito 5). */
export const objectIdSchema = z.string().regex(/^[a-f0-9]{24}$/, 'ID no válido');
export const idParams = z.object({ id: objectIdSchema }).strict();
