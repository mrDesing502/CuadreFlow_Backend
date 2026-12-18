import { z } from 'zod';
import { PERIOD_STATUSES } from './periods.model.js';

export const periodKey = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Formato YYYY-MM');

export const listPeriodsQuery = z
  .object({
    status: z.enum(PERIOD_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(100).optional(),
  })
  .strict();
export type ListPeriodsQuery = z.infer<typeof listPeriodsQuery>;

export const createPeriodBody = z.object({ key: periodKey }).strict();
export type CreatePeriodBody = z.infer<typeof createPeriodBody>;

export const cursorSchema = z.object({ k: periodKey }).strict();

export const closePeriodBody = z.object({ version: z.number().int().min(1) }).strict();
export type ClosePeriodBody = z.infer<typeof closePeriodBody>;

export const reopenPeriodBody = z.object({ version: z.number().int().min(0), reason: z.string().trim().min(10).max(500) }).strict();
export type ReopenPeriodBody = z.infer<typeof reopenPeriodBody>;
