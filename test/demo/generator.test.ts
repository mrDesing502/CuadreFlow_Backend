import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { DIFFICULTY_PRESETS, type SeededErrorType } from '../../scripts/demo/config.js';
import { BANK_FILE, SALES_FILE, type BankRow, type SaleRow } from '../../scripts/demo/model.js';
import { buildDemoFiles, GROUND_TRUTH_FILE, writeDemo, type DemoFiles } from '../../scripts/demo/generate.js';
import { Rng } from '../../scripts/demo/prng.js';
import { formatQ } from '../../scripts/demo/render.js';
import { parseRowKey } from '../../src/lib/normalize/rowKey.js';
import { ymdToDay } from '../../src/lib/normalize/dates.js';

const N = 4000;
const base = { seed: 42, sales: N, difficulty: 'default' as const, period: '2026-11' };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const hashes = (f: DemoFiles) => [sha(f.bankCsv), sha(f.salesXlsx), sha(f.groundTruth)];

let demo: DemoFiles;
let bankBy: Map<string, BankRow>;
let saleBy: Map<string, SaleRow>;

beforeAll(async () => {
  demo = await buildDemoFiles(base);
  bankBy = new Map(demo.data.bank.map((r) => [`bank:r${r.rowNo}`, r]));
  saleBy = new Map(demo.data.sales.map((r) => [`sales:r${r.rowNo}`, r]));
});

const sumBank = (keys: string[]) => keys.reduce((t, k) => t + (bankBy.get(k)?.amountCents ?? Number.NaN), 0);
const sumSales = (keys: string[]) => keys.reduce((t, k) => t + (saleBy.get(k)?.amountCents ?? Number.NaN), 0);

describe('PRNG mulberry32', () => {
  it('misma semilla → misma secuencia; distinta semilla → distinta', () => {
    const a = new Rng(7);
    const b = new Rng(7);
    const c = new Rng(8);
    const sa = Array.from({ length: 5 }, () => a.next());
    expect(Array.from({ length: 5 }, () => b.next())).toEqual(sa);
    expect(Array.from({ length: 5 }, () => c.next())).not.toEqual(sa);
    expect(sa.every((x) => x >= 0 && x < 1)).toBe(true);
  });
});

describe('generador demo: determinismo', () => {
  it('misma semilla → archivos idénticos byte a byte (también en disco)', async () => {
    const again = await buildDemoFiles(base);
    expect(hashes(again)).toEqual(hashes(demo));
    const d1 = await mkdtemp(join(tmpdir(), 'cf-demo-'));
    const d2 = await mkdtemp(join(tmpdir(), 'cf-demo-'));
    const w1 = await writeDemo(base, d1);
    const w2 = await writeDemo(base, d2);
    expect(w1.hashes).toEqual(w2.hashes);
    for (const name of [BANK_FILE, SALES_FILE, GROUND_TRUTH_FILE]) {
      expect(sha(await readFile(join(d1, name)))).toBe(sha(await readFile(join(d2, name))));
    }
  });

  it('semilla distinta → los tres archivos cambian', async () => {
    const other = await buildDemoFiles({ ...base, seed: 43 });
    const [a, b, c] = hashes(other);
    const [x, y, z] = hashes(demo);
    expect(a).not.toBe(x);
    expect(b).not.toBe(y);
    expect(c).not.toBe(z);
  });
});

describe('generador demo: mezcla y errores sembrados', () => {
  it('errores sembrados con los % de 03 §8.1', () => {
    const t = demo.data.truth;
    const cfg = DIFFICULTY_PRESETS.default;
    for (const [type, pct] of Object.entries(cfg.errors) as [SeededErrorType, number][]) {
      const got = t.errors.filter((e) => e.type === type).length;
      expect(got, type).toBe(Math.round(N * pct));
      expect(t.stats.errorsByType[type]).toBe(got);
    }
    expect(t.groups.filter((g) => g.kind === 'N:1')).toHaveLength(Math.round(N * cfg.partialPct));
  });

  it('mezcla de canales y montos redondos dentro de tolerancia', () => {
    const original = demo.data.sales.filter((s, i, arr) => i === 0 || arr[i - 1]?.reference !== s.reference);
    const share = (prefix: string) => original.filter((s) => s.description.startsWith(prefix)).length / original.length;
    expect(share('Efectivo')).toBeCloseTo(0.3, 1);
    expect(share('Tarjeta')).toBeCloseTo(0.5, 1);
    expect(share('Transferencia')).toBeCloseTo(0.2, 1);
    const round = original.filter((s) => DIFFICULTY_PRESETS.default.roundValues.includes(s.amountCents / 100)).length / original.length;
    expect(round).toBeGreaterThan(0.17);
    expect(round).toBeLessThan(0.25);
    const sorted = original.map((s) => s.amountCents).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    expect(median).toBeGreaterThan(12_000);
    expect(median).toBeLessThan(25_000);
  });

  it('dificultad: hard tiene más montos repetidos y más ruido que easy', async () => {
    const easy = await buildDemoFiles({ ...base, difficulty: 'easy' });
    const hard = await buildDemoFiles({ ...base, difficulty: 'hard' });
    const noRef = (f: DemoFiles) => f.data.bank.filter((b) => /^(CREDITO POR|TRANSFERENCIA RECIBIDA|ACREDITAMIENTO)/.test(b.description)).length;
    const roundCount = (f: DemoFiles) => f.data.sales.filter((s) => s.amountCents % 5000 === 0).length;
    expect(noRef(hard)).toBeGreaterThan(noRef(easy));
    expect(roundCount(hard)).toBeGreaterThan(roundCount(easy));
  });
});

describe('generador demo: coherencia del ground truth', () => {
  it('cada rowKey existe y cada fila aparece exactamente una vez (grupos + errores + ignorables)', () => {
    const t = demo.data.truth;
    const seen = new Map<string, number>();
    const add = (k: string) => seen.set(k, (seen.get(k) ?? 0) + 1);
    for (const g of t.groups) [...g.bank, ...g.sales].forEach(add);
    for (const e of t.errors) [...e.bank, ...e.sales].forEach(add);
    t.ignorable.forEach(add);
    for (const k of seen.keys()) {
      expect(parseRowKey(k), k).not.toBeNull();
      expect(bankBy.has(k) || saleBy.has(k), k).toBe(true);
    }
    expect([...seen.values()].every((n) => n === 1)).toBe(true);
    expect(seen.size).toBe(demo.data.bank.length + demo.data.sales.length);
    expect(t.stats.bankRows).toBe(demo.data.bank.length);
    expect(t.stats.salesRows).toBe(demo.data.sales.length);
  });

  it('las filas se numeran como el normalizador: encabezado = fila 1, datos desde la 2, por fecha', () => {
    demo.data.bank.forEach((r, i) => expect(r.rowNo).toBe(i + 2));
    demo.data.sales.forEach((r, i) => expect(r.rowNo).toBe(i + 2));
    const lines = demo.bankCsv.toString('utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(demo.data.bank.length + 1);
    expect(lines[0]).toBe('Fecha,Descripción,Referencia,Débito,Crédito');
    for (const l of lines.slice(1)) expect(l).toMatch(/^\d{2}\/\d{2}\/\d{4},[^,]*,\d{8},("?Q[\d,]+\.\d{2}"?)?,("?Q[\d,]+\.\d{2}"?)?$/);
    expect(formatQ(123_450)).toBe('Q1,234.50');
    expect(formatQ(100_000_000)).toBe('Q1,000,000.00');
  });

  it('las sumas de cada grupo cuadran (tarjeta: neto = bruto − comisión − IVA)', () => {
    for (const g of demo.data.truth.groups) {
      expect(sumBank(g.bank), g.id).toBe(sumSales(g.sales) - (g.feeCents ?? 0));
      if (g.channel === 'card') {
        const rate = (g.feeCents ?? 0) / sumSales(g.sales);
        expect(rate, g.id).toBeGreaterThan(0.02);
        expect(rate, g.id).toBeLessThan(0.07);
      } else expect(g.feeCents).toBeUndefined();
      if (g.kind === '1:N') expect(g.sales.length).toBeGreaterThanOrEqual(2);
      if (g.kind === 'N:1') expect(g.bank.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('cada error sembrado es coherente con su tipo', () => {
    const lastDay = (ymdToDay(2026, 11, 30) ?? 0) - DIFFICULTY_PRESETS.default.lagMax;
    for (const e of demo.data.truth.errors) {
      const b = bankBy.get(e.bank[0] ?? '');
      const s = saleBy.get(e.sales[0] ?? '');
      switch (e.type) {
        case 'venta_sin_cobro':
          expect(e.bank).toEqual([]);
          expect(s?.day).toBeLessThanOrEqual(lastDay);
          break;
        case 'pago_no_reportado':
          expect(e.sales).toEqual([]);
          expect(b?.amountCents).toBeGreaterThan(0);
          break;
        case 'monto_alterado':
          expect(Math.abs(e.deltaCents ?? 0)).toBeGreaterThanOrEqual(500);
          expect(Math.abs(e.deltaCents ?? 0)).toBeLessThanOrEqual(50_000);
          if (s?.description.startsWith('Transferencia')) expect(b?.amountCents).toBe((s.amountCents ?? 0) + (e.deltaCents ?? 0));
          break;
        case 'fecha_fuera_de_rango':
          expect(b?.amountCents).toBe(s?.amountCents);
          expect((b?.day ?? 0) - (s?.day ?? 0)).toBe(e.lagDays);
          expect(e.lagDays).toBeGreaterThanOrEqual(8);
          break;
        case 'duplicado': {
          const copy = b ?? s;
          const orig = b ? bankBy.get(e.of ?? '') : saleBy.get(e.of ?? '');
          expect(copy).toBeDefined();
          expect({ ...orig, rowNo: 0 }).toEqual({ ...copy, rowNo: 0 });
          expect(copy?.rowNo).toBe((orig?.rowNo ?? 0) + 1);
          break;
        }
      }
    }
    for (const k of demo.data.truth.ignorable) expect(bankBy.get(k)?.amountCents).toBeLessThan(0);
  });
});
