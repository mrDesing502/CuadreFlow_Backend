/**
 * Referencias bancarias → `refText` (texto limpio sin ruido ni números) + `refNums`
 * (boletas, autorizaciones). 03 §1.3. Se trunca antes de aplicar regex (04, requisito 7).
 */

export const CHANNELS = ['cash', 'card', 'transfer', 'check', 'unknown'] as const;
export type Channel = (typeof CHANNELS)[number];

/** Valor inicial de `settings.referenceNoise` (F4 lo hará configurable por negocio). */
export const DEFAULT_REFERENCE_NOISE: readonly string[] = (
  'DEP DEPOSITO DEPOSITOS TRF TRANSF TRANSFERENCIA TRANSFER POS ACH ABONO ACREDITAMIENTO CR DB NC ND ' +
  'PAGO PAGOS REF REFERENCIA NO NUM NUMERO BOLETA BOL AUT AUTORIZACION BI BANCA VIRTUAL ELECTRONICA EN ' +
  'LINEA MOVIL APP AGENCIA AG CAJA VENTANILLA CHEQUE CHQ SA S A LTDA DE DEL LA EL LOS LAS Y'
).split(' ');

/** Palabras de procesador POS: fijan `processor` y `channel = card` y luego salen de `refText`. */
const PROCESSOR_WORDS: Record<string, string | null> = {
  VISANET: 'VISANET',
  NEONET: 'NEONET',
  BAC: 'BAC',
  CREDOMATIC: 'BAC',
  VISA: null,
  MC: null,
  MASTERCARD: null,
};

const CHANNEL_HINTS: Record<string, Channel> = {
  TRF: 'transfer',
  TRANSF: 'transfer',
  TRANSFERENCIA: 'transfer',
  TRANSFER: 'transfer',
  ACH: 'transfer',
  CHEQUE: 'check',
  CHQ: 'check',
  EFECTIVO: 'cash',
  POS: 'card',
  TARJETA: 'card',
};

const MAX_REF_INPUT = 256;
const MAX_REF_TEXT = 120;
const MAX_REF_NUMS = 10;

export interface NormalizedRef {
  refText: string;
  refNums: string[];
  /** Tokens únicos ordenados: firma para alias (03 §4.3). */
  refSig: string;
  channel: Channel;
  processor: string | null;
}

/** Mayúsculas, sin tildes, solo [A-Z0-9] y espacios simples. */
export function foldText(raw: string, maxLen = MAX_REF_INPUT): string {
  return raw
    .slice(0, maxLen)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

const RE_DIGITS = /^\d+$/;
const RE_PREFIXED_NUM = /^([A-Z]{1,6})(\d{4,})$/;

export function normalizeRef(raw: string, noise: readonly string[] = DEFAULT_REFERENCE_NOISE): NormalizedRef {
  const noiseSet = new Set(noise);
  const tokens = foldText(raw).split(' ').filter(Boolean);
  const text: string[] = [];
  const nums: string[] = [];
  let processor: string | null = null;
  let channel: Channel = 'unknown';

  const pushNum = (digits: string) => {
    const n = digits.replace(/^0+/, '');
    if (n.length > 0 && !nums.includes(n) && nums.length < MAX_REF_NUMS) nums.push(n);
  };

  for (const tok of tokens) {
    if (RE_DIGITS.test(tok)) {
      if (tok.length >= 4) pushNum(tok); // < 4 dígitos: agencia/sucursal = ruido
      continue;
    }
    const pref = RE_PREFIXED_NUM.exec(tok);
    if (pref) {
      pushNum(pref[2] ?? '');
      const p = pref[1] ?? '';
      if (!noiseSet.has(p)) text.push(p);
      continue;
    }
    if (Object.hasOwn(PROCESSOR_WORDS, tok)) {
      processor ??= PROCESSOR_WORDS[tok] ?? null;
      channel = 'card';
      continue;
    }
    if (channel === 'unknown' && Object.hasOwn(CHANNEL_HINTS, tok)) channel = CHANNEL_HINTS[tok] ?? 'unknown';
    if (noiseSet.has(tok)) continue;
    text.push(tok);
  }

  const refText = text.join(' ').slice(0, MAX_REF_TEXT).trim();
  const refSig = [...new Set(text)].sort().join(' ').slice(0, MAX_REF_TEXT);
  return { refText, refNums: nums, refSig, channel, processor };
}
