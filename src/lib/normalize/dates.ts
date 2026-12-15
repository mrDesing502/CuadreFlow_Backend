/**
 * Fechas de calendario de Guatemala → `day` entero (días desde 1970-01-01). 03 §1.1 y 02 P2.
 * Funciones puras. Todo el texto se trunca antes de aplicar regex (04, requisito 7) y las
 * regex son lineales (sin cuantificadores anidados).
 */

export const DATE_FORMATS = ['dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

/** Celda de Excel con formato de fecha: se conserva el serial (nunca un Date local). */
export interface XlsxDate {
  kind: 'xlsxDate';
  serial: number;
}

const MS_PER_DAY = 86_400_000;
/** Rango aceptado: 1990-01-01 … 2100-12-31. Fuera de rango no es una fecha. */
export const MIN_DAY = Date.UTC(1990, 0, 1) / MS_PER_DAY;
export const MAX_DAY = Date.UTC(2100, 11, 31) / MS_PER_DAY;
const MAX_DATE_LEN = 40;

const MONTHS: Record<string, number> = {
  ENE: 1, ENERO: 1, JAN: 1, JANUARY: 1,
  FEB: 2, FEBRERO: 2, FEBRUARY: 2,
  MAR: 3, MARZO: 3, MARCH: 3,
  ABR: 4, ABRIL: 4, APR: 4, APRIL: 4,
  MAY: 5, MAYO: 5,
  JUN: 6, JUNIO: 6, JUNE: 6,
  JUL: 7, JULIO: 7, JULY: 7,
  AGO: 8, AGOSTO: 8, AUG: 8, AUGUST: 8,
  SEP: 9, SET: 9, SEPT: 9, SEPTIEMBRE: 9, SETIEMBRE: 9, SEPTEMBER: 9,
  OCT: 10, OCTUBRE: 10, OCTOBER: 10,
  NOV: 11, NOVIEMBRE: 11, NOVEMBER: 11,
  DIC: 12, DICIEMBRE: 12, DEC: 12, DECEMBER: 12,
};

/** Día desde la época para una fecha de calendario; null si es imposible (31/02) o fuera de rango. */
export function ymdToDay(y: number, m: number, d: number): number | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const ms = Date.UTC(y, m - 1, d);
  const dt = new Date(ms);
  // Round-trip: 31/02 se convertiría en 03/03; se rechaza en lugar de "corregir".
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  const day = ms / MS_PER_DAY;
  return day >= MIN_DAY && day <= MAX_DAY ? day : null;
}

export function dayToDate(day: number): Date {
  return new Date(day * MS_PER_DAY);
}

export function dayToIso(day: number): string {
  return dayToDate(day).toISOString().slice(0, 10);
}

const fullYear = (y: string): number => {
  const n = Number(y);
  if (y.length === 4) return n;
  return n < 70 ? 2000 + n : 1900 + n;
};

/** Serial de Excel → day. Sistema 1900 (por defecto) o 1904. Se trunca la fracción (hora). */
export function excelSerialToDay(serial: number, date1904 = false): number | null {
  if (!Number.isFinite(serial) || serial <= 0) return null;
  const whole = Math.floor(serial);
  // Sistema 1900: serial 25569 = 1970-01-01. Seriales < 61 arrastran el bug del 29-feb-1900
  // de Lotus, pero quedan fuera del rango válido (1990+) y se rechazan igual.
  const day = date1904 ? whole - 24107 : whole - 25569;
  return day >= MIN_DAY && day <= MAX_DAY ? day : null;
}

const TIME_SUFFIX = String.raw`(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?: ?[AP]\.?M\.?)?(?:Z|[+-]\d{2}:?\d{2})?)?`;
const RE_YMD = new RegExp(String.raw`^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})${TIME_SUFFIX}$`);
const RE_NUMERIC = new RegExp(String.raw`^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})${TIME_SUFFIX}$`);
const RE_TEXT_MONTH = /^(\d{1,2})[ /.-]{1,3}([A-Z]{3,10})\.?[ /.,-]{1,3}(\d{4}|\d{2})$/;

/**
 * Texto, número (serial Excel) o celda de fecha de Excel → day. null si no es una fecha válida.
 * `dateFormat` resuelve la ambigüedad dd/mm vs mm/dd (GT por defecto: dd/MM/yyyy).
 */
export function parseDay(
  input: string | number | XlsxDate | null | undefined,
  opts: { dateFormat?: DateFormat; date1904?: boolean } = {},
): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'object') return excelSerialToDay(input.serial, opts.date1904);
  if (typeof input === 'number') return excelSerialToDay(input, opts.date1904);

  const raw = input.trim();
  if (raw.length === 0 || raw.length > MAX_DATE_LEN) return null;
  const s = raw
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/\s+/g, ' ');

  let m = RE_YMD.exec(s);
  if (m) return ymdToDay(Number(m[1]), Number(m[2]), Number(m[3]));

  m = RE_NUMERIC.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = fullYear(m[3] ?? '');
    return opts.dateFormat === 'MM/dd/yyyy' ? ymdToDay(y, a, b) : ymdToDay(y, b, a);
  }

  // "03-DIC-26", "3 dic. 2026", "3 de diciembre de 2026"
  const t = s.replace(/ DE /g, ' ');
  m = RE_TEXT_MONTH.exec(t);
  if (m) {
    const month = MONTHS[m[2] ?? ''];
    if (!month) return null;
    return ymdToDay(fullYear(m[3] ?? ''), month, Number(m[1]));
  }
  return null;
}

/**
 * Sugerencia de orden a partir de una muestra (03 §1.1): si algún primer componente > 12
 * es dd/MM; si algún segundo > 12 y ningún primero, se *propone* MM/dd (no se decide en silencio).
 */
export function suggestDateOrder(samples: string[]): DateFormat | null {
  let firstOver12 = false;
  let secondOver12 = false;
  for (const raw of samples.slice(0, 500)) {
    const m = RE_NUMERIC.exec(raw.trim().slice(0, MAX_DATE_LEN));
    if (!m) continue;
    if (Number(m[1]) > 12) firstOver12 = true;
    if (Number(m[2]) > 12) secondOver12 = true;
  }
  if (firstOver12) return 'dd/MM/yyyy';
  if (secondOver12) return 'MM/dd/yyyy';
  return null;
}

/** Rango de días [startDay, endDay) de un período mensual "YYYY-MM". */
export function periodDayRange(key: string): { startDay: number; endDay: number } {
  const [y, m] = key.split('-').map(Number) as [number, number];
  return { startDay: Date.UTC(y, m - 1, 1) / MS_PER_DAY, endDay: Date.UTC(y, m, 1) / MS_PER_DAY };
}
