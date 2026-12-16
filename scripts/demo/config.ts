import type { CardType, CommissionSettings } from '../../src/lib/fees/commissions.js';

/**
 * Configuración del generador demo (03 §8.1 y §8.3). Los valores de comisión son
 * INVENTADOS para el demo (las tarifas reales de VisaNet/BAC/Neonet siguen pendientes con el
 * cliente, 00-decisiones): solo sirven para que el motor tenga algo que conciliar.
 */

export const DIFFICULTIES = ['easy', 'default', 'hard'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export type SeededErrorType = 'pago_no_reportado' | 'venta_sin_cobro' | 'monto_alterado' | 'fecha_fuera_de_rango' | 'duplicado';

export interface DemoConfig {
  /** Mezcla de canales de las ventas (fracciones). */
  channelMix: { cash: number; card: number; transfer: number };
  /** Mezcla de procesadores de las ventas con tarjeta. */
  processorMix: { VISANET: number; BAC: number; NEONET: number };
  /** Tipo de tarjeta y cuotas de las ventas con tarjeta. */
  cardMix: readonly (readonly [{ cardType: CardType; installments: number }, number])[];
  /** Log-normal de montos: mediana (centavos), sigma y tope. */
  amount: { medianCents: number; sigma: number; minCents: number; maxCents: number };
  /** Fracción de montos "redondos" y los valores posibles (quetzales). */
  roundPct: number;
  roundValues: readonly number[];
  /** Ruido en la referencia bancaria de transferencias. */
  noise: { noRefPct: number; typoPct: number; truncatePct: number; abbrevPct: number; truncateTo: number };
  /** Desfase banco − venta (días). */
  lag: { transfer: [number, number]; cash: [number, number]; partial: [number, number]; late: [number, number] };
  /** Fracción de ventas pagadas en 2–3 abonos parciales (N:1). */
  partialPct: number;
  /** Cargos bancarios sueltos por cada venta (mínimo 5). */
  bankChargesPerSale: number;
  /** Errores sembrados: fracción de las ventas. */
  errors: Record<SeededErrorType, number>;
  /** Ninguna venta sin cobro cae en los últimos `lagMax` días del período (arrastre, 03 §7.1). */
  lagMax: number;
}

const ERRORS: DemoConfig['errors'] = {
  pago_no_reportado: 0.01,
  venta_sin_cobro: 0.01,
  monto_alterado: 0.005,
  fecha_fuera_de_rango: 0.003,
  duplicado: 0.003,
};

const BASE: DemoConfig = {
  channelMix: { cash: 0.3, card: 0.5, transfer: 0.2 },
  processorMix: { VISANET: 0.6, BAC: 0.25, NEONET: 0.15 },
  cardMix: [
    [{ cardType: 'debit', installments: 1 }, 0.45],
    [{ cardType: 'credit', installments: 1 }, 0.45],
    [{ cardType: 'credit', installments: 3 }, 0.1],
  ],
  amount: { medianCents: 18_000, sigma: 1.0, minCents: 500, maxCents: 4_000_000 },
  roundPct: 0.2,
  roundValues: [50, 100, 150, 200, 250, 300, 500, 1000],
  noise: { noRefPct: 0.05, typoPct: 0.03, truncatePct: 0.5, abbrevPct: 0.5, truncateTo: 20 },
  lag: { transfer: [0, 2], cash: [0, 3], partial: [0, 4], late: [8, 20] },
  partialPct: 0.02,
  bankChargesPerSale: 0.002,
  errors: ERRORS,
  lagMax: 5,
};

/** Niveles de dificultad (03 §8.3): más ruido de referencia, más lag y más montos repetidos. */
export const DIFFICULTY_PRESETS: Record<Difficulty, DemoConfig> = {
  easy: {
    ...BASE,
    roundPct: 0.1,
    noise: { noRefPct: 0.02, typoPct: 0.01, truncatePct: 0.2, abbrevPct: 0.3, truncateTo: 24 },
    lag: { transfer: [0, 1], cash: [0, 2], partial: [0, 3], late: [8, 20] },
  },
  default: BASE,
  hard: {
    ...BASE,
    roundPct: 0.3,
    noise: { noRefPct: 0.1, typoPct: 0.06, truncatePct: 0.8, abbrevPct: 0.7, truncateTo: 16 },
    lag: { transfer: [0, 3], cash: [0, 4], partial: [0, 5], late: [8, 20] },
  },
};

/**
 * Comisiones demo con el modelo de `settings` (03 §6.1). VisaNet y Neonet liquidan en lote
 * diario; BAC por transacción. IVA 12 % sobre la comisión; retenciones desactivadas.
 */
export const DEMO_COMMISSIONS: CommissionSettings = {
  processors: [
    {
      code: 'VISANET',
      aliases: ['VISANET', 'VISA NET', 'VNET'],
      settlement: { mode: 'daily_batch', daysMin: 1, daysMax: 3 },
      fees: [
        { cardType: 'debit', installments: 1, pct: 0.025, fixedCents: 0 },
        { cardType: 'credit', installments: 1, pct: 0.035, fixedCents: 0 },
        { cardType: 'credit', installments: 3, pct: 0.05, fixedCents: 0 },
      ],
      defaultFee: { pct: 0.035, fixedCents: 0 },
      vatOnFee: { enabled: true, rate: 0.12 },
      withholdings: [{ name: 'Retención IVA', base: 'sale_vat', rate: 0.15, enabled: false }],
      rounding: 'per_transaction',
    },
    {
      code: 'BAC',
      aliases: ['BAC', 'CREDOMATIC', 'BAC CREDOMATIC'],
      settlement: { mode: 'per_transaction', daysMin: 1, daysMax: 2 },
      fees: [
        { cardType: 'debit', installments: 1, pct: 0.022, fixedCents: 0 },
        { cardType: 'credit', installments: 1, pct: 0.032, fixedCents: 0 },
        { cardType: 'credit', installments: 3, pct: 0.048, fixedCents: 0 },
      ],
      defaultFee: { pct: 0.032, fixedCents: 0 },
      vatOnFee: { enabled: true, rate: 0.12 },
      withholdings: [],
      rounding: 'per_transaction',
    },
    {
      code: 'NEONET',
      aliases: ['NEONET', 'NEO NET'],
      settlement: { mode: 'daily_batch', daysMin: 1, daysMax: 2 },
      fees: [
        { cardType: 'debit', installments: 1, pct: 0.02, fixedCents: 100 },
        { cardType: 'credit', installments: 1, pct: 0.03, fixedCents: 100 },
        { cardType: 'credit', installments: 3, pct: 0.045, fixedCents: 100 },
      ],
      defaultFee: { pct: 0.03, fixedCents: 100 },
      vatOnFee: { enabled: true, rate: 0.12 },
      withholdings: [],
      rounding: 'per_transaction',
    },
  ],
  feeInferenceRange: { minPct: 0.01, maxPct: 0.08 },
};
