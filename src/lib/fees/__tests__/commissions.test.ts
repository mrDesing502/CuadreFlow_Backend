import { describe, expect, it } from 'vitest';
import { applyRate, expectedNet, findFee, findProcessor, type ProcessorSettings } from '../commissions.js';

const proc: ProcessorSettings = {
  code: 'VISANET',
  aliases: ['VISANET', 'VISA NET'],
  settlement: { mode: 'daily_batch', daysMin: 1, daysMax: 3 },
  fees: [
    { cardType: 'debit', installments: 1, pct: 0.025, fixedCents: 0 },
    { cardType: 'credit', installments: 3, pct: 0.05, fixedCents: 100 },
  ],
  defaultFee: { pct: 0.035, fixedCents: 0 },
  vatOnFee: { enabled: true, rate: 0.12 },
  withholdings: [{ name: 'Retención IVA', base: 'sale_vat', rate: 0.15, enabled: false }],
  rounding: 'per_transaction',
};

describe('comisiones POS (03 §6)', () => {
  it('applyRate redondea half-up exacto, sin errores de coma flotante', () => {
    expect(applyRate(10_000, 0.035)).toBe(350);
    expect(applyRate(30, 0.05)).toBe(2); // 1.5 → 2
    expect(applyRate(10, 0.15)).toBe(2); // 1.5 → 2 (0.15*10 en float = 1.4999…)
    expect(applyRate(-30, 0.05)).toBe(-2); // simétrico
    expect(applyRate(1_000_000_000_000, 0.123456)).toBe(123_456_000_000);
  });

  it('findFee usa la regla exacta y si no la hay, defaultFee', () => {
    expect(findFee(proc, 'debit', 1)).toEqual({ pct: 0.025, fixedCents: 0 });
    expect(findFee(proc, 'credit', 3)).toEqual({ pct: 0.05, fixedCents: 100 });
    expect(findFee(proc, 'credit', 1)).toEqual(proc.defaultFee);
    expect(findFee(proc, null)).toEqual(proc.defaultFee);
  });

  it('expectedNet: comisión + IVA de la comisión, retenciones solo si están activas', () => {
    // Q1,000.00 crédito 3 cuotas: fee = 5000 + 100 = 5100; IVA = 612; neto = 100000 − 5712.
    expect(expectedNet(100_000, proc, findFee(proc, 'credit', 3))).toEqual({
      gross: 100_000,
      fee: 5_100,
      feeVat: 612,
      withholding: 0,
      net: 94_288,
    });
    const withRet = { ...proc, withholdings: [{ name: 'Retención IVA', base: 'sale_vat' as const, rate: 0.15, enabled: true }] };
    // IVA incluido en Q1,120.00 = Q120.00 → retención 15 % = Q18.00.
    expect(expectedNet(112_000, withRet, { pct: 0, fixedCents: 0 }).withholding).toBe(1_800);
    expect(expectedNet(112_000, { ...proc, vatOnFee: { enabled: false, rate: 0.12 } }, { pct: 0.01, fixedCents: 0 }).feeVat).toBe(0);
  });

  it('findProcessor por código o alias', () => {
    const settings = { processors: [proc], feeInferenceRange: { minPct: 0.01, maxPct: 0.08 } };
    expect(findProcessor(settings, 'visa net')?.code).toBe('VISANET');
    expect(findProcessor(settings, 'NEONET')).toBeUndefined();
    expect(findProcessor(settings, null)).toBeUndefined();
  });
});
