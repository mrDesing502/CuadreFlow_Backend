import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildXlsx, serialOf } from '../../../../../test/fixtures.js';
import { DataError } from '../../../../lib/files/errors.js';
import { sniffFile } from '../../../../lib/files/sniff.js';
import { prescanXlsx } from '../../../../lib/files/zipScan.js';
import { ymdToDay } from '../../../../lib/normalize/dates.js';
import { detectDelimiter, readCsvRows } from '../csv.js';
import { columnIndex, isDateFormatCode, readXlsxRows } from '../xlsx.js';
import { normalizeRow, resolveColumns, type TemplateSnapshot } from '../applyTemplate.js';
import type { RawRow } from '../types.js';

let dir: string;
let n = 0;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cf-parsers-'));
});
const file = async (data: string | Buffer, name = `f${n++}`) => {
  const p = join(dir, name);
  await writeFile(p, data);
  return p;
};
const collect = async (it: AsyncGenerator<RawRow>) => {
  const out: RawRow[] = [];
  for await (const r of it) out.push(r);
  return out;
};
const rejects = async (p: Promise<unknown>, code: string) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DataError);
  expect((err as DataError).code).toBe(code);
};

const tpl: TemplateSnapshot = {
  source: 'bank',
  fileType: 'csv',
  headerRow: 0,
  columns: { date: 'Fecha', description: 'Descripción', reference: 'Referencia', debit: 'Débito', credit: 'Crédito' },
  parse: { dateFormat: 'dd/MM/yyyy', decimalSep: '.', thousandsSep: ',', signMode: 'debitCredit' },
  defaultCurrency: 'GTQ',
};

describe('sniff por magic bytes', () => {
  it('rechaza un .exe renombrado a .csv y texto renombrado a .xlsx', async () => {
    await rejects(sniffFile(await file(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)])), 'csv'), 'UNSUPPORTED_FILE');
    await rejects(sniffFile(await file('Fecha,Monto\n'), 'xlsx'), 'UNSUPPORTED_FILE');
    await rejects(sniffFile(await file(Buffer.from('a,b\n\u0000\u0001')), 'csv'), 'UNSUPPORTED_FILE');
    await rejects(sniffFile(await file(''), 'csv'), 'UNSUPPORTED_FILE');
  });

  it('detecta UTF-8 o Latin-1', async () => {
    expect(await sniffFile(await file('Descripción,Monto\n'), 'csv')).toEqual({ type: 'csv', encoding: 'utf8' });
    expect(await sniffFile(await file(Buffer.from('Descripci\xf3n,Monto\n', 'latin1')), 'csv')).toEqual({
      type: 'csv',
      encoding: 'latin1',
    });
  });
});

describe('CSV por streams', () => {
  it('detecta delimitador, BOM y Latin-1; las fórmulas se leen como texto', async () => {
    expect(detectDelimiter('a;b;c\n1;2;3\n')).toBe(';');
    expect(detectDelimiter('a\tb\n1\t2\n')).toBe('\t');
    expect(detectDelimiter('"x,y";b\n1;2\n')).toBe(';');
    const p = await file(Buffer.from('﻿Fecha;Descripción\n01/12/2026;"=HYPERLINK(""http://x"",""y"")"\n'));
    const rows = await collect(readCsvRows(p, { encoding: 'utf8' }));
    expect(rows[0]?.cells).toEqual(['Fecha', 'Descripción']);
    expect(rows[1]?.cells[1]).toBe('=HYPERLINK("http://x","y")');
    const l1 = await file(Buffer.from('Descripci\xf3n,Monto\nPago Pe\xf1a,1\n', 'latin1'));
    const lr = await collect(readCsvRows(l1, { encoding: 'latin1' }));
    expect(lr[1]?.cells[0]).toBe('Pago Peña');
  });

  it('fila de 10 MB → FILE_LIMIT (max_record_size)', async () => {
    const p = await file(`a,b\n${'x'.repeat(10 * 1024 * 1024)},1\n`);
    await rejects(collect(readCsvRows(p, { encoding: 'utf8' })), 'FILE_LIMIT');
  });

  it('más de 50 columnas → FILE_LIMIT; celda > 1 KB se trunca', async () => {
    const p = await file(`${Array.from({ length: 60 }, (_, i) => `c${i}`).join(',')}\n`);
    await rejects(collect(readCsvRows(p, { encoding: 'utf8' })), 'FILE_LIMIT');
    const q = await file(`a,b\n${'y'.repeat(5000)},1\n`);
    const rows = await collect(readCsvRows(q, { encoding: 'utf8' }));
    expect((rows[1]?.cells[0] as string).length).toBe(1024);
  });
});

describe('XLSX por streams (lector propio)', () => {
  it('lee shared strings, inline, números y fechas como serial (sin desfase UTC-6)', async () => {
    const p = await file(
      await buildXlsx([
        ['Fecha', 'Descripción', 'Monto'],
        [{ date: serialOf(2026, 12, 3) }, 'Depósito', 1234.5],
        [{ date: serialOf(2026, 12, 4) }, { inline: '=CMD()' }, -10],
      ]),
    );
    const rows = await collect(readXlsxRows(p));
    expect(rows).toHaveLength(3);
    expect(rows[1]?.cells).toEqual([{ kind: 'xlsxDate', serial: serialOf(2026, 12, 3) }, 'Depósito', 1234.5]);
    expect(rows[2]?.cells[1]).toBe('=CMD()');
    expect(rows[2]?.rowNo).toBe(3);
  });

  it('libro con sistema 1904 se normaliza al serial 1900', async () => {
    const p = await file(await buildXlsx([['F'], [{ date: serialOf(2026, 12, 3) - 1462 }]], { date1904: true }));
    const rows = await collect(readXlsxRows(p));
    expect(rows[1]?.cells[0]).toEqual({ kind: 'xlsxDate', serial: serialOf(2026, 12, 3) });
  });

  it('rechaza DOCTYPE (XXE) en las partes XML, en el pre-scan y en el lector', async () => {
    const p = await file(await buildXlsx([['a']], { doctypeInSheet: true }));
    await rejects(prescanXlsx(p), 'UNSUPPORTED_FILE');
    await rejects(collect(readXlsxRows(p)), 'UNSUPPORTED_FILE');
  });

  it('hoja inexistente → TEMPLATE_MISMATCH; hoja por nombre', async () => {
    const p = await file(await buildXlsx([['a'], ['b']], { sheetName: 'Movimientos' }));
    expect((await collect(readXlsxRows(p, { sheet: 'movimientos' }))).length).toBe(2);
    await rejects(collect(readXlsxRows(p, { sheet: 'Otra' })), 'TEMPLATE_MISMATCH');
  });

  it('formato de fecha y columnas', () => {
    expect(isDateFormatCode('dd/mm/yyyy')).toBe(true);
    expect(isDateFormatCode('[$-409]d-mmm-yy;@')).toBe(true);
    expect(isDateFormatCode('#,##0.00 "Q"')).toBe(false);
    expect(isDateFormatCode('General')).toBe(false);
    expect(columnIndex('A1')).toBe(0);
    expect(columnIndex('AB12')).toBe(27);
  });
});

describe('pre-scan de zip (anti zip-bomb y macros)', () => {
  it('zip bomb por ratio → ZIP_LIMIT', async () => {
    const bomb = Buffer.alloc(20 * 1024 * 1024, 0x41);
    const p = await file(await buildXlsx([['a']], { extraEntries: [{ name: 'xl/media/bomb.xml', data: bomb }] }));
    await rejects(prescanXlsx(p), 'ZIP_LIMIT');
  });

  it('demasiadas entradas → ZIP_LIMIT; macros → UNSUPPORTED_FILE', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ name: `xl/x${i}.xml`, data: Buffer.from('<a/>') }));
    await rejects(prescanXlsx(await file(await buildXlsx([['a']], { extraEntries: many }))), 'ZIP_LIMIT');
    const vba = await file(await buildXlsx([['a']], { extraEntries: [{ name: 'xl/vbaProject.bin', data: Buffer.from('x') }] }));
    await rejects(prescanXlsx(vba), 'UNSUPPORTED_FILE');
    const xlsm = await file(await buildXlsx([['a']], { contentTypesExtra: '.macroEnabled' }));
    await rejects(prescanXlsx(xlsm), 'UNSUPPORTED_FILE');
  });

  it('un xlsx sano pasa; un zip que no es libro no', async () => {
    await expect(prescanXlsx(await file(await buildXlsx([['a']])))).resolves.toBeUndefined();
    await rejects(prescanXlsx(await file(Buffer.from('PK\u0003\u0004basura'))), 'UNSUPPORTED_FILE');
  });
});

describe('plantilla y normalización de fila', () => {
  it('resuelve columnas por nombre (sin tildes) o índice y reporta faltantes', () => {
    const ok = resolveColumns(tpl, ['FECHA', 'descripcion', 'Referencia', 'Debito', 'Credito']);
    expect(ok.issues).toEqual([]);
    expect(ok.columns).toEqual({ date: 0, description: 1, reference: 2, debit: 3, credit: 4 });
    const bad = resolveColumns(tpl, ['Fecha', 'Monto']);
    expect(bad.issues.map((i) => i.path)).toEqual(['columns.description', 'columns.reference', 'columns.debit', 'columns.credit']);
  });

  it('encabezado __proto__ no contamina prototipos', () => {
    const r = resolveColumns({ ...tpl, columns: { date: 'Fecha', amount: 'Monto' }, parse: { ...tpl.parse, signMode: 'signed' } }, [
      '__proto__',
      'constructor',
      'Fecha',
      'Monto',
    ]);
    expect(r.columns).toEqual({ date: 2, amount: 3 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(r.columns)).toBe(Object.prototype);
  });

  it('débito/crédito, tipo D/C, moneda y errores de fila', () => {
    const cols = { date: 0, description: 1, reference: 2, debit: 3, credit: 4 };
    const credit = normalizeRow(['03/12/2026', 'DEPOSITO VISANET', 'No.000452311', '', '1,234.50'], cols, tpl);
    expect(credit).toMatchObject({ ok: true, row: { amountCents: 123450, day: ymdToDay(2026, 12, 3), currency: 'GTQ', processor: 'VISANET' } });
    const debit = normalizeRow(['03/12/2026', 'Cheque', '', '50.00', ''], cols, tpl);
    expect(debit).toMatchObject({ ok: true, row: { amountCents: -5000, channel: 'check' } });
    expect(normalizeRow(['03/12/2026', '', '', '1', '2'], cols, tpl)).toMatchObject({ ok: false, error: { code: 'AMOUNT_BOTH' } });
    expect(normalizeRow(['31/02/2026', '', '', '1', ''], cols, tpl)).toMatchObject({ ok: false, error: { code: 'DATE_INVALID' } });
    expect(normalizeRow(['03/12/2026', '', '', '', ''], cols, tpl)).toMatchObject({ ok: false, error: { code: 'AMOUNT_ZERO' } });

    const typed: TemplateSnapshot = { ...tpl, columns: { date: 0, amount: 1, type: 2, currency: 3 }, parse: { ...tpl.parse, signMode: 'typeColumn' } };
    expect(normalizeRow(['03/12/2026', '10.00', 'Débito', 'USD'], { date: 0, amount: 1, type: 2, currency: 3 }, typed)).toMatchObject({
      ok: true,
      row: { amountCents: -1000, currency: 'USD' },
    });
    expect(normalizeRow(['03/12/2026', '10.00', '?', ''], { date: 0, amount: 1, type: 2, currency: 3 }, typed)).toMatchObject({
      ok: false,
      error: { code: 'TYPE_INVALID' },
    });
    expect(normalizeRow(['03/12/2026', '10.00', 'C', 'EUR'], { date: 0, amount: 1, type: 2, currency: 3 }, typed)).toMatchObject({
      ok: false,
      error: { code: 'CURRENCY_INVALID' },
    });
  });

  it('celda de fórmula se normaliza como texto (sin evaluar) y el mensaje de error no filtra contenido', () => {
    const r = normalizeRow(['=1+1', 'x', '', '1', ''], { date: 0, description: 1, reference: 2, debit: 3, credit: 4 }, tpl);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).not.toContain('=1+1');
  });
});
