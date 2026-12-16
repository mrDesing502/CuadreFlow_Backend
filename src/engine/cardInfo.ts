import { foldText } from '../lib/normalize/reference.js';
import type { CardType } from '../lib/fees/commissions.js';

/**
 * Tipo de tarjeta y cuotas desde el texto de la venta (03 §6.3). Las ventas del demo (y muchos
 * POS) no traen columna propia: lo dicen en la descripción ("Tarjeta VisaNet Crédito 3 cuotas").
 * Si no se reconoce, `cardType` queda null y el motor prueba todas las tarifas del procesador.
 */
const RE_INSTALLMENTS = /\b(\d{1,2}) ?(?:CUOTAS?|MESES)\b/;

export function parseCardInfo(text: string | null | undefined): { cardType: CardType | null; installments: number } {
  if (!text) return { cardType: null, installments: 1 };
  const t = ` ${foldText(text, 200)} `;
  let cardType: CardType | null = null;
  if (/ (DEBITO|DEBIT) /.test(t)) cardType = 'debit';
  else if (/ (CREDITO|CREDIT|CUOTAS?) /.test(t)) cardType = 'credit';
  const m = RE_INSTALLMENTS.exec(t);
  const n = m ? Number(m[1]) : 1;
  return { cardType, installments: n >= 1 && n <= 48 ? n : 1 };
}
