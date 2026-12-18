import { z } from 'zod';

/** jobId deterministas de lib/queue/queues.ts. Cualquier otra forma es 400 (nunca se busca en Redis). */
export const jobParams = z
  .object({
    id: z.string().regex(/^(normalize|export)-[a-f0-9]{24}$|^match-[a-f0-9]{24}-[a-f0-9]{24}$|^close-[a-f0-9]{24}-v[1-9]\d{0,8}$/, 'ID de job no válido'),
  })
  .strict();
