/**
 * Montos → centavos enteros con operaciones de string (03 §1.2). Nunca parseFloat * 100.
 * Convención única de signo: positivo = dinero que entra al comercio.
 */

export type Currency = 'GTQ' | 'USD';
export const CURRENCIES = ['GTQ', 'USD'] as const;

/** |amountCents| ≤ 10^13 (Q100 000 millones). */
export const MAX_ABS_CENTS = 10_000_000_000_000;
const MAX_AMOUNT_LEN = 40;

export interface AmountOptions {
  decimalSep: '.' | ',';
  thousandsSep: ',' | '.' | ' ' | '';
}

export type AmountResult =
  | { ok: true; cents: number; currency?: Currency; rounded: boolean }
  | { ok: false; code: 'AMOUNT_INVALID' | 'AMOUNT_OUT_OF_RANGE' };

const GT_DEFAULT: AmountOptions = { decimalSep: '.', thousandsSep: ',' };

function detectCurrency(s: string): Currency | undefined {
  if (/US\$|USD|\$/.test(s)) return 'USD';
  if (/GTQ|QTZ|Q/.test(s)) return 'GTQ';
  return undefined;
}

/** Redondeo half-even de "entero.fracción" (fracción de cualquier largo) a centavos. */
function toCents(intPart: string, frac: string): { cents: number; rounded: boolean } {
  const intDigits = intPart.replace(/^0+(?=\d)/, '') || '0';
  if (intDigits.length > 12) return { cents: Number.POSITIVE_INFINITY, rounded: false };
  const two = (frac + '00').slice(0, 2);
  let cents = Number(intDigits) * 100 + Number(two);
  const rest = frac.slice(2);
  let rounded = false;
  if (rest.length > 0 && /[1-9]/.test(rest)) {
    rounded = true;
    const half = rest[0] === '5' && !/[1-9]/.test(rest.slice(1));
    if (half) {
      if (cents % 2 === 1) cents += 1; // half-even
    } else if (Number(rest[0]) >= 5) {
      cents += 1;
    }
  }
  return { cents, rounded };
}

/**
 * Texto o número → centavos con signo. Reglas de separadores (03 §1.2):
 * - con `.` y `,` el último que aparece es el decimal;
 * - uno solo, una vez, con 1–2 dígitos detrás → decimal;
 * - uno solo seguido de exactamente 3 dígitos → ambiguo: decide la plantilla;
 * - uno solo repetido → miles.
 */
export function parseAmountCents(
  raw: string | number | null | undefined,
  opts: AmountOptions = GT_DEFAULT,
): AmountResult {
  if (raw === null || raw === undefined) return { ok: false, code: 'AMOUNT_INVALID' };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ok: false, code: 'AMOUNT_INVALID' };
    const cents = Math.round(raw * 100);
    if (!Number.isSafeInteger(cents) || Math.abs(cents) > MAX_ABS_CENTS) return { ok: false, code: 'AMOUNT_OUT_OF_RANGE' };
    return { ok: true, cents: cents === 0 ? 0 : cents, rounded: Math.abs(raw * 100 - cents) > 1e-6 };
  }

  let s = raw.trim();
  if (s.length === 0 || s.length > MAX_AMOUNT_LEN) return { ok: false, code: 'AMOUNT_INVALID' };
  s = s.toUpperCase().replace(/[\s\u00a0\u202f]/g, '');
  const currency = detectCurrency(s);
  s = s.replace(/US\$|USD|GTQ|QTZ|\$|Q/g, '');

  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.endsWith('DB')) {
    negative = !negative;
    s = s.slice(0, -2);
  } else if (s.endsWith('CR')) {
    s = s.slice(0, -2);
  }
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.endsWith('-')) {
    negative = !negative;
    s = s.slice(0, -1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  if (!/^[0-9.,']+$/.test(s) || !/\d/.test(s)) return { ok: false, code: 'AMOUNT_INVALID' };
  s = s.replace(/'/g, ''); // apóstrofo como separador de miles (algunos exportadores)

  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  let intPart: string;
  let frac = '';

  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? '.' : ',';
    const thou = dec === '.' ? ',' : '.';
    const idx = s.lastIndexOf(dec);
    if (s.indexOf(dec) !== idx) return { ok: false, code: 'AMOUNT_INVALID' };
    intPart = s.slice(0, idx).split(thou).join('');
    frac = s.slice(idx + 1);
    if (frac.includes(thou)) return { ok: false, code: 'AMOUNT_INVALID' };
  } else if (lastDot >= 0 || lastComma >= 0) {
    const c = lastDot >= 0 ? '.' : ',';
    const parts = s.split(c);
    if (parts.length > 2) {
      intPart = parts.join(''); // repetido → miles
    } else {
      const after = parts[1] ?? '';
      let isDecimal: boolean;
      if (after.length === 3) isDecimal = c === opts.decimalSep; // ambiguo → plantilla
      else if (after.length >= 1 && after.length <= 2) isDecimal = true;
      else isDecimal = c === opts.decimalSep;
      if (isDecimal) {
        intPart = parts[0] ?? '';
        frac = after;
      } else {
        if (after.length !== 3) return { ok: false, code: 'AMOUNT_INVALID' };
        intPart = parts.join('');
      }
    }
  } else {
    intPart = s;
  }
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(frac) || intPart.length + frac.length === 0) {
    return { ok: false, code: 'AMOUNT_INVALID' };
  }

  const { cents, rounded } = toCents(intPart || '0', frac);
  if (!Number.isSafeInteger(cents) || cents > MAX_ABS_CENTS) return { ok: false, code: 'AMOUNT_OUT_OF_RANGE' };
  const signed = negative && cents !== 0 ? -cents : cents;
  return currency ? { ok: true, cents: signed, currency, rounded } : { ok: true, cents: signed, rounded };
}

/** "GTQ", "Q", "QTZ", "USD", "US$", "$" → moneda; null si no se reconoce. */
export function parseCurrency(raw: string | number | null | undefined): Currency | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toUpperCase().slice(0, 10);
  if (s === 'GTQ' || s === 'Q' || s === 'QTZ' || s === 'QUETZALES') return 'GTQ';
  if (s === 'USD' || s === 'US$' || s === '$' || s === 'DOLARES' || s === 'DÓLARES') return 'USD';
  return null;
}
