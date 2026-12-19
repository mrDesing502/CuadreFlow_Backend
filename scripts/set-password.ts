/**
 * Cambia la contraseña de un usuario y cierra todas sus sesiones abiertas.
 * Uso: npm run user:password -- --email a@b.com
 * La contraseña se pide por la variable CF_NEW_PASSWORD o por stdin (no queda en el historial).
 */
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { loadEnv } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { connectMongo, disconnectMongo } from '../src/lib/db/mongo.js';
import { usersService } from '../src/modules/users/users.service.js';

const env = loadEnv();
const { values } = parseArgs({ options: { email: { type: 'string' } } });

let password = process.env.CF_NEW_PASSWORD;
if (!password) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  password = await rl.question('Contraseña nueva (mín. 12 caracteres): ');
  rl.close();
}

const input = z
  .object({
    email: z.email(),
    password: z.string().min(12).max(256),
  })
  .parse({ ...values, password });

const logger = createLogger({ ...env, LOG_LEVEL: 'warn' });
await connectMongo(env.MONGO_URI, logger);
try {
  const user = await usersService.setPassword(input);
  if (user) {
    console.log(`Contraseña actualizada y sesiones cerradas: ${user.email}`);
  } else {
    console.error('No existe un usuario con ese correo');
    process.exitCode = 1;
  }
} finally {
  await disconnectMongo();
}
