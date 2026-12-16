import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { pino } from 'pino';
import { buildDemoFiles } from '../demo/generate.js';
import { DIFFICULTIES, type Difficulty } from '../demo/config.js';
import { connectMongo, disconnectMongo } from '../../src/lib/db/mongo.js';
import { resetDatabase, runPipeline } from '../accuracy/pipeline.js';

/**
 * `npm run bench` (03 §2.6): el job `match` completo — lectura de Mongo, motor, `bulkWrite` de
 * matches y alertas, publicación — sobre al menos 50 000 filas de banco y 50 000 de ventas. Por
 * defecto genera el demo con 111 000 ventas (≈ 50 000 filas de banco). Sale con código ≠ 0 si
 * supera `--max-ms` (30 s). La importación (F1) se mide aparte y no cuenta.
 *
 *   npm run bench -- [--sales 114000] [--seed 42] [--difficulty default] [--max-ms 30000]
 */
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    sales: { type: 'string', default: '114000' },
    seed: { type: 'string', default: '42' },
    difficulty: { type: 'string', default: 'default' },
    period: { type: 'string', default: '2026-11' },
    'max-ms': { type: 'string', default: '30000' },
  },
  strict: true,
});
const difficulty = values.difficulty as Difficulty;
if (!DIFFICULTIES.includes(difficulty)) throw new Error(`dificultad desconocida: ${difficulty}`);
const maxMs = Number(values['max-ms']);

const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
const uploadDir = await mkdtemp(join(tmpdir(), 'cf-bench-'));
try {
  await connectMongo(replSet.getUri('cuadreflow_bench'), pino({ level: 'silent' }));
  await resetDatabase();
  const tGen = performance.now();
  const files = await buildDemoFiles({ seed: Number(values.seed), sales: Number(values.sales), difficulty, period: values.period });
  const genMs = performance.now() - tGen;
  const res = await runPipeline(files, uploadDir);
  const s = res.stats;
  const secs = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
  console.log(`Bench del job match — demo seed ${values.seed} ${difficulty}: banco ${res.bankRows} filas, ventas ${res.salesRows} filas`);
  console.log(`  generar demo ${secs(genMs)} · importar (F1, no cuenta) ${secs(res.importMs)}`);
  console.log(
    `  job match ${secs(res.matchMs)} = carga ${secs(s.phasesMs.load ?? 0)} + motor ${secs(s.phasesMs.engine ?? 0)} + escritura ${secs(s.phasesMs.write ?? 0)} + publicación y resto ${secs(Math.max(0, res.matchMs - (s.phasesMs.load ?? 0) - (s.phasesMs.engine ?? 0) - (s.phasesMs.write ?? 0)))}`,
  );
  console.log(`  matches ${s.matches} (auto ${s.autoMatches}, sugeridos ${s.suggestedMatches}) · alertas ${s.alerts} · nodos subset-sum ${s.subsetNodes} · RSS pico del proceso ${s.peakRssMb} MB`);
  if (res.bankRows < 50_000 || res.salesRows < 50_000) console.log('  AVISO: menos de 50 000 filas por lado; sube --sales');
  if (res.matchMs > maxMs) {
    console.log(`  FALLA: ${secs(res.matchMs)} > ${secs(maxMs)}`);
    process.exitCode = 1;
  } else console.log(`  OK: ${secs(res.matchMs)} ≤ ${secs(maxMs)}`);
} finally {
  await disconnectMongo();
  await replSet.stop();
  await rm(uploadDir, { recursive: true, force: true });
}
