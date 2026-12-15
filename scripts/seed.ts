import { pino } from 'pino';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/lib/db/mongo.js';
import { seedSystemTemplates } from '../src/modules/templates/templates.seeds.js';

/** Siembra (idempotente) de plantillas de sistema. El API también lo hace al arrancar. */
const env = loadEnv();
const log = pino({ level: 'info' });
await connectMongo(env.MONGO_URI, log);
const n = await seedSystemTemplates();
log.info({ templates: n }, 'plantillas de sistema sembradas');
await disconnectMongo();
