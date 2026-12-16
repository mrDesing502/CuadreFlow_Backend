import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DIFFICULTIES, type Difficulty } from './config.js';
import { BANK_FILE, SALES_FILE, generateDemo, type DemoData, type GenerateOptions } from './model.js';
import { renderBankCsv, renderSalesXlsx } from './render.js';

/**
 * `npm run demo:generate -- --seed 42 --sales 50000 --difficulty default --period 2026-11 --out demo-data/seed-42`
 * Escribe `banco.csv`, `ventas.xlsx` y `ground-truth.json` (03 §8.1).
 */

export const GROUND_TRUTH_FILE = 'ground-truth.json';

export interface DemoFiles {
  data: DemoData;
  bankCsv: Buffer;
  salesXlsx: Buffer;
  groundTruth: Buffer;
}

export async function buildDemoFiles(opts: GenerateOptions): Promise<DemoFiles> {
  const data = generateDemo(opts);
  return {
    data,
    bankCsv: renderBankCsv(data.bank),
    salesXlsx: await renderSalesXlsx(data.sales),
    groundTruth: Buffer.from(JSON.stringify(data.truth, null, 2) + '\n', 'utf8'),
  };
}

export async function writeDemo(opts: GenerateOptions, outDir: string): Promise<{ files: DemoFiles; hashes: Record<string, string> }> {
  const files = await buildDemoFiles(opts);
  await mkdir(outDir, { recursive: true });
  const entries: [string, Buffer][] = [
    [BANK_FILE, files.bankCsv],
    [SALES_FILE, files.salesXlsx],
    [GROUND_TRUTH_FILE, files.groundTruth],
  ];
  const hashes: Record<string, string> = {};
  for (const [name, buf] of entries) {
    await writeFile(join(outDir, name), buf);
    hashes[name] = createHash('sha256').update(buf).digest('hex');
  }
  return { files, hashes };
}

function parseCli(argv: string[]): { opts: GenerateOptions; out: string } {
  const { values } = parseArgs({
    args: argv,
    options: {
      seed: { type: 'string', default: '42' },
      sales: { type: 'string', default: '50000' },
      difficulty: { type: 'string', default: 'default' },
      period: { type: 'string', default: '2026-11' },
      out: { type: 'string' },
    },
    strict: true,
  });
  const difficulty = values.difficulty as Difficulty;
  if (!DIFFICULTIES.includes(difficulty)) throw new Error(`--difficulty debe ser ${DIFFICULTIES.join(' | ')}`);
  const opts: GenerateOptions = { seed: Number(values.seed), sales: Number(values.sales), difficulty, period: values.period };
  return { opts, out: resolve(values.out ?? join('demo-data', `seed-${opts.seed}-${difficulty}`)) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { opts, out } = parseCli(process.argv.slice(2));
    const t0 = performance.now();
    const { files, hashes } = await writeDemo(opts, out);
    const ms = Math.round(performance.now() - t0);
    const s = files.data.truth.stats;
    console.log(`Demo generado en ${out} (${ms} ms)`);
    console.log(`  ventas=${s.salesRows} banco=${s.bankRows} grupos=${JSON.stringify(s.groupsByKind)} ignorables=${s.ignorable}`);
    console.log(`  errores=${JSON.stringify(s.errorsByType)}`);
    for (const [name, h] of Object.entries(hashes)) console.log(`  sha256 ${name} ${h}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
