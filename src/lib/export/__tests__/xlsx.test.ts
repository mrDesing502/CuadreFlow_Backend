import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readXlsxRows } from '../../../workers/normalize/parsers/xlsx.js';
import { sanitizeSheetNames, writeXlsx, type XlsxCell } from '../xlsx.js';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'xlsx-test-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function* gen(rows: XlsxCell[][]) {
  for (const r of rows) yield r;
}
async function read(path: string, sheet?: string | number) {
  const out: XlsxCell[][] = [];
  for await (const r of readXlsxRows(path, sheet === undefined ? {} : { sheet })) out.push(r.cells as XlsxCell[]);
  return out;
}

describe('writeXlsx', () => {
  it('escribe valores, montos numéricos, tildes y escapa fórmulas', async () => {
    const path = join(dir, 'a.xlsx');
    const { bytes } = await writeXlsx(path, [
      {
        name: 'Conciliación',
        columns: [
          { header: 'Descripción', kind: 'text', width: 30 },
          { header: 'Monto', kind: 'money' },
          { header: 'Cant', kind: 'int' },
        ],
        rows: gen([
          ['Café Ñandú ñ á', 123456, 3],
          ['=1+1', -5, null],
          ['@cmd <b> & "x"', 0, 7],
          ['con\u0001control', 1050, 1],
        ]),
      },
    ]);
    expect(bytes).toBe((await stat(path)).size);
    const rows = await read(path);
    expect(rows[0]).toEqual(['Descripción', 'Monto', 'Cant']);
    expect(rows[1]).toEqual(['Café Ñandú ñ á', 1234.56, 3]);
    expect(rows[2]?.[0]).toBe("'=1+1");
    expect(rows[2]?.[1]).toBe(-0.05);
    expect(rows[3]?.[0]).toBe(`'@cmd <b> & "x"`);
    expect(rows[4]?.[0]).toBe('concontrol');
    expect(rows[4]?.[1]).toBe(10.5);
  });

  it('varias hojas en orden con nombres saneados y únicos', async () => {
    const path = join(dir, 'b.xlsx');
    await writeXlsx(path, [
      { name: 'A/B:C*?[x]\\', columns: [{ header: 'h', kind: 'text' }], rows: gen([['uno']]) },
      { name: 'a b c x', columns: [{ header: 'h', kind: 'text' }], rows: gen([['dos']]) },
      { name: '='.repeat(40), columns: [{ header: 'h', kind: 'text' }], rows: gen([]) },
    ]);
    expect((await read(path, 0))[1]).toEqual(['uno']);
    expect((await read(path, 'a b c x (2)'))[1]).toEqual(['dos']);
    const names = sanitizeSheetNames(['A/B:C*?[x]\\', 'a b c x', '='.repeat(40), '', "'x'"]);
    expect(names[0]).toBe('A B C x');
    expect(names[1]).toBe('a b c x (2)');
    expect(names[2]).toHaveLength(31);
    expect(names[2]?.startsWith('_=')).toBe(true);
    expect(names[3]).toBe('Hoja');
    expect(names[4]).toBe('x');
  });

  it('50k filas: termina y el heap crece de forma acotada', async () => {
    const path = join(dir, 'big.xlsx');
    const N = 50_000;
    async function* many() {
      for (let i = 0; i < N; i++) yield [`Fila ${i} descripción`, `REF-${i}`, i * 7, i];
    }
    global.gc?.();
    const before = process.memoryUsage().heapUsed;
    let peak = before;
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 20);
    await writeXlsx(path, [
      {
        name: 'Datos',
        columns: [
          { header: 'D', kind: 'text' },
          { header: 'R', kind: 'text' },
          { header: 'M', kind: 'money' },
          { header: 'N', kind: 'int' },
        ],
        rows: many(),
      },
    ]);
    clearInterval(timer);
    expect(peak - before).toBeLessThan(150 * 1024 * 1024);
    let count = 0;
    let last: XlsxCell[] = [];
    for await (const r of readXlsxRows(path)) {
      count++;
      last = r.cells as XlsxCell[];
    }
    expect(count).toBe(N + 1);
    expect(last[3]).toBe(N - 1);
  }, 60_000);
});
