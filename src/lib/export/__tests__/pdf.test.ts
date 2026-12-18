import { describe, expect, it } from 'vitest';
import { PdfDocument, toWinAnsi } from '../pdf.js';

const DATE = new Date(Date.UTC(2026, 11, 17, 10, 0, 0));

function sample(rows = 3): Buffer {
  const doc = new PdfDocument({ creationDate: DATE });
  doc.title('Resumen de conciliación').heading('Totales').paragraph('Texto (con) paréntesis \\ y más.').spacer();
  doc.table(
    [
      { header: 'Referencia', align: 'left', width: 300 },
      { header: 'Monto', align: 'right', width: 150 },
    ],
    Array.from({ length: rows }, (_v, i) => [`Fila ${i + 1}`, `${i * 100}.00`]),
  );
  return doc.toBuffer();
}

describe('PdfDocument', () => {
  it('cabecera, xref, startxref y %%EOF correctos', () => {
    const buf = sample();
    const s = buf.toString('latin1');
    expect(s.startsWith('%PDF-1.4')).toBe(true);
    expect(s.endsWith('%%EOF\n')).toBe(true);
    const start = Number(/startxref\n(\d+)\n%%EOF/.exec(s)?.[1]);
    expect(s.slice(start, start + 4)).toBe('xref');
    const lines = s.slice(start).split('\n');
    const size = Number(/^0 (\d+)$/.exec(lines[1] ?? '')?.[1]);
    expect(size).toBeGreaterThan(5);
    for (let n = 1; n < size; n++) {
      const entry = lines[2 + n] ?? '';
      expect(entry).toMatch(/^\d{10} 00000 n $/);
      const off = Number(entry.slice(0, 10));
      expect(s.slice(off, off + `${n} 0 obj`.length)).toBe(`${n} 0 obj`);
    }
    expect(s).toContain(`/Size ${size} /Root 1 0 R`);
    expect(s).toContain('/Producer (CuadreFlow)');
    expect(s).toContain('/CreationDate (D:20261217100000Z)');
  });

  it('es determinista', () => {
    expect(sample(20).equals(sample(20))).toBe(true);
  });

  it('pagina una tabla de ~200 filas', () => {
    const s = sample(200).toString('latin1');
    const count = Number(/\/Type \/Pages \/Count (\d+)/.exec(s)?.[1]);
    expect(count).toBeGreaterThan(3);
    expect((s.match(/\/Type \/Page /g) ?? []).length).toBe(count);
  });

  it('codifica WinAnsi y escapa', () => {
    expect(toWinAnsi('Conciliación ñ')).toContain(0xf3);
    expect(toWinAnsi('ñ')).toEqual([0xf1]);
    expect(toWinAnsi('€“”—😀\u0001')).toEqual([0x80, 0x93, 0x94, 0x97, 63]);
    const s = sample().toString('latin1');
    expect(s).toContain('/Encoding /WinAnsiEncoding');
  });
});
