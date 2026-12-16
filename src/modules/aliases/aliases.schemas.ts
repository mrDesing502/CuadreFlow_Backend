import { z } from 'zod';

export const listAliasesQuery = z
  .object({
    q: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(64).optional(),
  })
  .strict();
export type ListAliasesQuery = z.infer<typeof listAliasesQuery>;

export const createAliasBody = z
  .object({
    bankRef: z.string().trim().min(1).max(120),
    salesRef: z.string().trim().min(1).max(120),
  })
  .strict();
export type CreateAliasBody = z.infer<typeof createAliasBody>;
