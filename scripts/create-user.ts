/**
 * Crea un usuario (no hay registro público).
 * Uso: npm run user:create -- --email a@b.com --name "Ana" --role owner [--business <ObjectId>]
 * La contraseña se pide por la variable CF_NEW_PASSWORD o por stdin (no queda en el historial).
 */
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { loadEnv } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { connectMongo, disconnectMongo } from '../src/lib/db/mongo.js';
import { ROLES } from '../src/modules/users/users.model.js';
import { usersService } from '../src/modules/users/users.service.js';

const env = loadEnv();
const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string', default: 'owner' },
    business: { type: 'string' },
  },
});

let password = process.env.CF_NEW_PASSWORD;
if (!password) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  password = await rl.question('Contraseña (mín. 12 caracteres): ');
  rl.close();
}

const input = z
  .object({
    email: z.email(),
    name: z.string().min(1).max(120),
    role: z.enum(ROLES),
    business: z.string().regex(/^[a-f0-9]{24}$/).optional(),
    password: z.string().min(12).max(256),
  })
  .parse({ ...values, password });

const logger = createLogger({ ...env, LOG_LEVEL: 'warn' });
await connectMongo(env.MONGO_URI, logger);
try {
  const user = await usersService.createUser({ ...input, businessId: input.business });
  console.log(`Usuario creado: ${user.email} (${user.role}) en el negocio ${user.businessId}`);
} finally {
  await disconnectMongo();
}
