/**
 * Comisiones POS (03 §6). Tipos del bloque `settings.commissions` y cálculo del neto esperado.
 * Funciones puras y exactas: los porcentajes se pasan a partes por millón y se opera con BigInt,
 * así `gross × pct` nunca sufre errores de coma flotante en el borde de .5 (03 §6.2).
 * Lo usan el generador demo (F2), el motor (F3, pasadas P3a/P3b) y `settings` (F4).
 */

export const CARD_TYPES = ['debit', 'credit'] as const;
export type CardType = (typeof CARD_TYPES)[number];

export interface FeeRule {
  cardType: CardType;
  /** 1 = contado; 3, 6, … = Visa cuotas. */
  installments: number;
  /** Fracción (0.035 = 3.5 %). */
  pct: number;
  fixedCents: number;
}

export interface Withholding {
  name: string;
  /** `gross`: sobre la venta; `sale_vat`: sobre el IVA incluido en la venta. */
  base: 'gross' | 'sale_vat';
  rate: number;
  enabled: boolean;
}

export interface ProcessorSettings {
  code: string;
  aliases: string[];
  settlement: { mode: 'daily_batch' | 'per_transaction'; daysMin: number; daysMax: number };
  fees: FeeRule[];
  defaultFee: { pct: number; fixedCents: number };
  vatOnFee: { enabled: boolean; rate: number };
  withholdings: Withholding[];
  rounding: 'per_transaction';
}

export interface CommissionSettings {
  processors: ProcessorSettings[];
  feeInferenceRange: { minPct: number; maxPct: number };
}

/** IVA de Guatemala incluido en el precio de venta (03 §6.2). */
export const SALE_VAT_RATE = 0.12;

const PPM = 1_000_000n;
const toPpm = (rate: number): bigint => BigInt(Math.round(rate * 1_000_000));

/** round(a / b) half-up (lejos de cero), con enteros. b > 0. */
function roundDiv(a: bigint, b: bigint): bigint {
  const neg = a < 0n;
  const abs = neg ? -a : a;
  const q = (2n * abs + b) / (2n * b);
  return neg ? -q : q;
}

/** round(cents × rate) half-up, exacto. */
export function applyRate(cents: number, rate: number): number {
  return Number(roundDiv(BigInt(cents) * toPpm(rate), PPM));
}

/** Tarifa para tipo de tarjeta y cuotas; si no hay regla exacta, `defaultFee`. */
export function findFee(
  proc: Pick<ProcessorSettings, 'fees' | 'defaultFee'>,
  cardType: CardType | null | undefined,
  installments = 1,
): { pct: number; fixedCents: number } {
  const rule = proc.fees.find((f) => f.cardType === cardType && f.installments === installments);
  return rule ? { pct: rule.pct, fixedCents: rule.fixedCents } : proc.defaultFee;
}

export interface NetBreakdown {
  gross: number;
  fee: number;
  feeVat: number;
  withholding: number;
  net: number;
}

/**
 * Neto que el procesador acredita por una venta (03 §6.2), redondeo half-up por paso:
 * fee = round(gross×pct)+fixed · feeVat = round(fee×iva) · withholding = Σ round(base×rate).
 */
export function expectedNet(
  gross: number,
  proc: Pick<ProcessorSettings, 'vatOnFee' | 'withholdings'>,
  fee: { pct: number; fixedCents: number },
): NetBreakdown {
  const f = applyRate(gross, fee.pct) + fee.fixedCents;
  const feeVat = proc.vatOnFee.enabled ? applyRate(f, proc.vatOnFee.rate) : 0;
  const saleVat = Number(roundDiv(BigInt(gross) * toPpm(SALE_VAT_RATE), toPpm(1 + SALE_VAT_RATE)));
  let withholding = 0;
  for (const w of proc.withholdings) {
    if (!w.enabled) continue;
    withholding += applyRate(w.base === 'gross' ? gross : saleVat, w.rate);
  }
  return { gross, fee: f, feeVat, withholding, net: gross - f - feeVat - withholding };
}

/** Procesador por código o alias (mayúsculas, como sale de `normalizeRef`). */
export function findProcessor(settings: CommissionSettings, code: string | null | undefined): ProcessorSettings | undefined {
  if (!code) return undefined;
  const c = code.toUpperCase();
  return settings.processors.find((p) => p.code === c || p.aliases.includes(c));
}
