import { describe, expect, it } from 'vitest';
import { dayToIso, excelSerialToDay, parseDay, periodDayRange, suggestDateOrder, ymdToDay } from '../dates.js';
import { parseAmountCents, parseCurrency } from '../money.js';
import { normalizeRef } from '../reference.js';
import { contentHash, hash16, rowHash } from '../hash.js';
import { headerFingerprint, normalizeHeader, sanitizeFileName } from '../text.js';
import { escapeFormula } from '../../files/formula.js';

const d = (y: number, m: number, dd: number) => ymdToDay(y, m, dd);

describe('fechas GT → day', () => {
  it('dd/mm/aaaa por defecto, con separadores / - . y año de 2 dígitos', () => {
    expect(parseDay('03/12/2026')).toBe(d(2026, 12, 3));
    expect(parseDay('3-12-2026')).toBe(d(2026, 12, 3));
    expect(parseDay('03.12.26')).toBe(d(2026, 12, 3));
    expect(parseDay('01/01/85')).toBe(d(1985, 1, 1) ?? null);
    expect(parseDay('03/12/2026 14:35')).toBe(d(2026, 12, 3));
    expect(parseDay('03/12/2026 2:35 PM')).toBe(d(2026, 12, 3));
  });

  it('MM/dd cuando la plantilla lo indica, ISO siempre', () => {
    expect(parseDay('12/03/2026', { dateFormat: 'MM/dd/yyyy' })).toBe(d(2026, 12, 3));
    expect(parseDay('2026-12-03')).toBe(d(2026, 12, 3));
    expect(parseDay('2026-12-03T23:59:59Z')).toBe(d(2026, 12, 3));
  });

  it('meses en español e inglés, SET = septiembre, punto final y "de"', () => {
    expect(parseDay('03-DIC-26')).toBe(d(2026, 12, 3));
    expect(parseDay('3 dic. 2026')).toBe(d(2026, 12, 3));
    expect(parseDay('15-SET-2026')).toBe(d(2026, 9, 15));
    expect(parseDay('15 sep 2026')).toBe(d(2026, 9, 15));
    expect(parseDay('1 de enero de 2027')).toBe(d(2027, 1, 1));
    expect(parseDay('10-Aug-2026')).toBe(d(2026, 8, 10));
    expect(parseDay('3 Dícembre 2026')).toBeNull();
  });

  it('fechas imposibles o fuera de rango son error (no se corrigen)', () => {
    expect(parseDay('31/02/2026')).toBeNull();
    expect(parseDay('29/02/2025')).toBeNull();
    expect(parseDay('29/02/2024')).toBe(d(2024, 2, 29));
    expect(parseDay('01/01/1950')).toBeNull();
    expect(parseDay('')).toBeNull();
    expect(parseDay('no es fecha')).toBeNull();
  });

  it('serial de Excel 1900 y 1904, celda de fecha sin desfase de zona horaria', () => {
    expect(excelSerialToDay(46359)).toBe(d(2026, 12, 3)); // 2026-12-03
    expect(excelSerialToDay(46359.99)).toBe(d(2026, 12, 3)); // la hora se trunca
    expect(excelSerialToDay(46359 - 1462, true)).toBe(d(2026, 12, 3));
    expect(parseDay({ kind: 'xlsxDate', serial: 46359 })).toBe(d(2026, 12, 3));
    expect(excelSerialToDay(10)).toBeNull();
  });

  it('ReDoS: entradas largas se rechazan sin evaluar regex costosas', () => {
    const t0 = performance.now();
    expect(parseDay('1'.repeat(100_000))).toBeNull();
    expect(parseDay(`${'1/'.repeat(50_000)}x`)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it('sugiere el orden con una muestra y no decide si es ambiguo', () => {
    expect(suggestDateOrder(['01/02/2026', '25/02/2026'])).toBe('dd/MM/yyyy');
    expect(suggestDateOrder(['02/25/2026', '02/01/2026'])).toBe('MM/dd/yyyy');
    expect(suggestDateOrder(['01/02/2026'])).toBeNull();
  });

  it('rango de días del período mensual', () => {
    const r = periodDayRange('2026-12');
    expect(dayToIso(r.startDay)).toBe('2026-12-01');
    expect(dayToIso(r.endDay)).toBe('2027-01-01');
  });
});

describe('montos → centavos', () => {
  const ok = (raw: string | number, opts?: Parameters<typeof parseAmountCents>[1]) => {
    const r = parseAmountCents(raw, opts);
    if (!r.ok) throw new Error(`no parseó ${String(raw)}`);
    return r.cents;
  };

  it('formatos GT habituales', () => {
    expect(ok('Q1,234.50')).toBe(123450);
    expect(ok('GTQ 1,234.50')).toBe(123450);
    expect(ok('1234.5')).toBe(123450);
    expect(ok('1,234')).toBe(123400); // ambiguo → GT: coma = miles
    expect(ok('1,234,567')).toBe(123456700);
    expect(ok('0.10')).toBe(10);
    expect(ok('1\u00a0234.50')).toBe(123450);
  });

  it('coma decimal y último separador decimal', () => {
    expect(ok('1.234,50')).toBe(123450);
    expect(ok('1234,5')).toBe(123450);
    expect(ok('1.234', { decimalSep: ',', thousandsSep: '.' })).toBe(123400);
  });

  it('negativos: paréntesis, signo al inicio o al final, sufijo DB', () => {
    expect(ok('(1,234.50)')).toBe(-123450);
    expect(ok('-1,234.50')).toBe(-123450);
    expect(ok('1234.50-')).toBe(-123450);
    expect(ok('500.00 DB')).toBe(-50000);
    expect(ok('500.00 CR')).toBe(50000);
  });

  it('exactitud: sin errores de coma flotante y half-even con más de 2 decimales', () => {
    expect(ok('1.15')).toBe(115);
    expect(ok(1.15)).toBe(115);
    expect(ok('0.125')).toBe(12);
    expect(ok('0.135')).toBe(14);
    expect(ok('0.1251')).toBe(13);
    expect(parseAmountCents('1.239')).toMatchObject({ ok: true, cents: 124, rounded: true });
  });

  it('moneda detectada en el texto', () => {
    expect(parseAmountCents('US$ 10.00')).toMatchObject({ ok: true, cents: 1000, currency: 'USD' });
    expect(parseAmountCents('$10')).toMatchObject({ currency: 'USD' });
    expect(parseCurrency('Q')).toBe('GTQ');
    expect(parseCurrency('usd')).toBe('USD');
    expect(parseCurrency('EUR')).toBeNull();
  });

  it('rechaza basura, rangos absurdos y entradas largas', () => {
    expect(parseAmountCents('abc').ok).toBe(false);
    expect(parseAmountCents('=1+1').ok).toBe(false);
    expect(parseAmountCents('1.234.5,6,7').ok).toBe(false);
    expect(parseAmountCents('99999999999999999').ok).toBe(false);
    expect(parseAmountCents('1'.repeat(1000)).ok).toBe(false);
    expect(parseAmountCents(Number.NaN).ok).toBe(false);
  });
});

describe('referencias', () => {
  it('ejemplo de 03 §1.3', () => {
    const r = normalizeRef('DEP. TRF No.000452311 Distrib. El Sol, S.A.');
    expect(r.refText).toBe('DISTRIB SOL');
    expect(r.refNums).toEqual(['452311']);
    expect(r.refSig).toBe('DISTRIB SOL');
    expect(r.channel).toBe('transfer');
  });

  it('procesador POS fija canal tarjeta; números con prefijo y tildes', () => {
    const r = normalizeRef('DEPOSITO VISANET LOTE 004512 AUT987654 Pérez');
    expect(r.processor).toBe('VISANET');
    expect(r.channel).toBe('card');
    expect(r.refNums).toEqual(['4512', '987654']);
    expect(r.refText).toBe('LOTE PEREZ');
  });

  it('descarta números cortos (agencia) y es lineal con entradas enormes', () => {
    expect(normalizeRef('AG 12 CAJA 3').refNums).toEqual([]);
    const t0 = performance.now();
    normalizeRef('A'.repeat(1_000_000));
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe('hashes, encabezados y nombres de archivo', () => {
  it('hash16 de 16 bytes; rowHash distingue ocurrencias del mismo contenido', () => {
    expect(hash16('a').length).toBe(16);
    const ch = contentHash({ source: 'bank', currency: 'GTQ', day: 1, amountCents: 5000, refKey: '', descKey: '' });
    expect(rowHash(ch, 0).equals(rowHash(ch, 0))).toBe(true);
    expect(rowHash(ch, 0).equals(rowHash(ch, 1))).toBe(false);
  });

  it('huella de encabezados ignora tildes, mayúsculas y vacíos al final', () => {
    expect(normalizeHeader('  Débito (Q) ')).toBe('debito q');
    expect(headerFingerprint(['Fecha', 'Débito', '']).equals(headerFingerprint(['FECHA', 'debito']))).toBe(true);
  });

  it('sanea el nombre original (path traversal, control)', () => {
    expect(sanitizeFileName('../../etc/passwd.csv')).toBe('passwd.csv');
    expect(sanitizeFileName('C:\\x\\..\\estado\u0000.csv')).toBe('estado.csv');
    expect(sanitizeFileName('..')).toBe('archivo');
    expect(sanitizeFileName('a'.repeat(400)).length).toBe(255);
  });

  it('escapa fórmulas para el export (CSV/formula injection)', () => {
    for (const s of ['=HYPERLINK("http://x","y")', '+1', '-2+3', '@SUM(A1)', '\tx', '\rx']) {
      expect(escapeFormula(s)).toBe(`'${s}`);
    }
    expect(escapeFormula('DEP 123')).toBe('DEP 123');
  });
});
