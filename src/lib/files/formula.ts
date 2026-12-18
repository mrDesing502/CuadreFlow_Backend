/**
 * Anti formula injection (04: helper y test en F1, uso en el export de F5).
 * Una celda de texto que empieza con = + - @ TAB o CR se prefija con un apóstrofo.
 * Los montos se escriben como número, nunca pasan por aquí.
 */
export function escapeFormula(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}
