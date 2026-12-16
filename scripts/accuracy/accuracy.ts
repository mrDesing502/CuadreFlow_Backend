import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { pino } from 'pino';
import { buildDemoFiles } from '../demo/generate.js';
import { DIFFICULTIES, type Difficulty } from '../demo/config.js';
import { mergeEngineSettings, runEngineAll } from '../../src/engine/index.js';
import { connectMongo, disconnectMongo } from '../../src/lib/db/mongo.js';
import { periodDayRange } from '../../src/lib/normalize/dates.js';
import { evaluate, meetsTargets, type AccuracyReport, type EvalAlert, type EvalMatch } from './metrics.js';
import { demoToEngineTx } from './pureInput.js';
import { resetDatabase, runPipeline } from './pipeline.js';
import { formatDetail, formatRow } from './report.js';

/**
 * `npm run accuracy` (03 §8.2–§8.3): por cada semilla y dificultad genera el demo, lo importa con
 * las plantillas de sistema (Mongo en memoria), corre el worker `match` y compara contra
 * `ground-truth.json`. Metas exigidas en `default` en TODAS las semillas: ≥ 85 % de grupos
 * auto-conciliados, ≥ 99 % de precisión de auto y 100 % de errores sembrados detectados con su
 * tipo. `easy` y `hard` son informativos. Protocolo anti-sobreajuste: calibrar con las semillas
 * 1–3 y validar con 4–5 sin tocar nada; el reporte las separa. Sale con código ≠ 0 si una meta
 * falla (sirve para CI).
 *
 *   npm run accuracy -- [--seeds 1,2,3,4,5] [--difficulties easy,default,hard] [--sales 50000]
 *                       [--engine-only] [--verbose]
 */

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    seeds: { type: 'string', default: '1,2,3,4,5' },
    difficulties: { type: 'string', default: DIFFICULTIES.join(',') },
    sales: { type: 'string', default: '50000' },
    period: { type: 'string', default: '2026-11' },
    calibration: { type: 'string', default: '1,2,3' },
    'engine-only': { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
  },
  strict: true,
});

const seeds = values.seeds.split(',').map(Number);
const difficulties = values.difficulties.split(',') as Difficulty[];
const calibration = new Set(values.calibration.split(',').map(Number));
const sales = Number(values.sales);
for (const d of difficulties) if (!DIFFICULTIES.includes(d)) throw new Error(`dificultad desconocida: ${d}`);

let replSet: MongoMemoryReplSet | undefined;
let uploadDir = '';
if (!values['engine-only']) {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(replSet.getUri('cuadreflow_accuracy'), pino({ level: 'silent' }));
  uploadDir = await mkdtemp(join(tmpdir(), 'cf-accuracy-'));
}

const mode = values['engine-only'] ? 'solo motor (sin Mongo)' : 'pipeline real (F1 + worker match, Mongo en memoria)';
console.log(`Precisión del motor — ${mode}; ${sales} ventas por corrida; calibración = semillas ${[...calibration].join(',')}\n`);

const failures: string[] = [];
const summary: { label: string; r: AccuracyReport }[] = [];
try {
  for (const difficulty of difficulties) {
    for (const seed of seeds) {
      const files = await buildDemoFiles({ seed, sales, difficulty, period: values.period });
      const rowInfo = new Map<string, { day: number; amountCents: number }>();
      for (const r of files.data.bank) rowInfo.set(`bank:r${r.rowNo}`, r);
      for (const r of files.data.sales) rowInfo.set(`sales:r${r.rowNo}`, r);
      let matches: EvalMatch[];
      let alerts: EvalAlert[];
      let ms: number;
      let extra = '';
      if (values['engine-only']) {
        const { bank, sales: s } = demoToEngineTx(files.data);
        const t0 = performance.now();
        const settings = mergeEngineSettings({ commissions: files.data.truth.commissions });
        const { stages } = runEngineAll({ bank, sales: s, settings, period: periodDayRange(values.period) });
        ms = performance.now() - t0;
        matches = stages.flatMap((st) => st.matches).map((m) => ({ pass: m.pass, status: m.status, bank: m.bankIds, sales: m.salesIds }));
        alerts = stages.flatMap((st) => st.alerts).map((a) => ({ type: a.type, keys: a.txIds }));
      } else {
        await resetDatabase();
        const res = await runPipeline(files, uploadDir);
        matches = res.matches;
        alerts = res.alerts;
        ms = res.matchMs;
        extra = `    worker match: ${(res.matchMs / 1000).toFixed(1)} s (motor ${res.stats.phasesMs.engine} ms, carga ${res.stats.phasesMs.load} ms, escritura ${res.stats.phasesMs.write} ms), RSS pico ${res.stats.peakRssMb} MB; import ${(res.importMs / 1000).toFixed(1)} s; filas banco ${res.bankRows}, ventas ${res.salesRows}`;
      }
      const r = evaluate(files.data.truth, matches, alerts, rowInfo);
      const role = calibration.has(seed) ? 'cal' : 'val';
      const label = `${difficulty} s${seed} (${role})`;
      summary.push({ label, r });
      console.log(formatRow(label, r, ms));
      console.log(formatDetail(r));
      if (extra) console.log(extra);
      if (values.verbose) {
        console.log(`    ejemplos FP auto: ${JSON.stringify(r.samples.autoFp.slice(0, 5))}`);
        console.log(`    ejemplos no detectados: ${JSON.stringify(r.samples.missed.slice(0, 10))}`);
      }
      if (difficulty === 'default') {
        for (const f of meetsTargets(r)) failures.push(`${label}: ${f}`);
      }
    }
  }
} finally {
  if (replSet) {
    await disconnectMongo();
    await replSet.stop();
    await rm(uploadDir, { recursive: true, force: true });
  }
}

const avg = (sel: (r: AccuracyReport) => number, filter: (l: string) => boolean) => {
  const xs = summary.filter((x) => filter(x.label)).map((x) => sel(x.r));
  return xs.length ? `${((xs.reduce((a, b) => a + b, 0) / xs.length) * 100).toFixed(2)} %` : '—';
};
console.log('\nPromedios por dificultad (auto · precisión · detección):');
for (const d of difficulties) {
  const f = (l: string) => l.startsWith(`${d} `);
  console.log(`  ${d.padEnd(8)} ${avg((r) => r.autoRate, f)} · ${avg((r) => r.autoPrecision, f)} · ${avg((r) => r.detectionRate, f)}`);
}
if (failures.length > 0) {
  console.log(`\nMETAS NO CUMPLIDAS (default):\n  ${failures.join('\n  ')}`);
  process.exitCode = 1;
} else console.log('\nMetas de 03 §8.2 cumplidas en default para todas las semillas.');
