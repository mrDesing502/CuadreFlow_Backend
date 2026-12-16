/**
 * Días hábiles sobre el entero `day` (días desde 1970-01-01, que fue jueves). 03 §2.3: la ventana
 * de fechas se mide en días hábiles, así un fin de semana no deja fuera un abono normal.
 */

/** 0 = domingo … 6 = sábado. */
export function weekday(day: number): number {
  return (((day + 4) % 7) + 7) % 7;
}

export function isBusinessDay(day: number, holidays: ReadonlySet<number>): boolean {
  const w = weekday(day);
  return w !== 0 && w !== 6 && !holidays.has(day);
}

/**
 * Desfase banco − venta en días hábiles: cuenta los días hábiles en (venta, banco].
 * Si el banco es anterior o igual a la venta devuelve el desfase calendario (≤ 0).
 */
export function businessLag(saleDay: number, bankDay: number, holidays: ReadonlySet<number>): number {
  if (bankDay <= saleDay) return bankDay - saleDay;
  let n = 0;
  for (let d = saleDay + 1; d <= bankDay; d++) if (isBusinessDay(d, holidays)) n++;
  return n;
}

/** Último día calendario que todavía está a ≤ maxBiz días hábiles de `saleDay`. */
export function lastDayWithin(saleDay: number, maxBiz: number, holidays: ReadonlySet<number>): number {
  let d = saleDay;
  let n = 0;
  // Avanza mientras el siguiente día no supere el máximo de hábiles (los no hábiles no cuentan).
  for (let guard = 0; guard < 400; guard++) {
    const next = d + 1;
    const add = isBusinessDay(next, holidays) ? 1 : 0;
    if (n + add > maxBiz) break;
    n += add;
    d = next;
  }
  return d;
}

/** Primer día calendario `b` tal que businessLag(b, bankDay) ≤ maxBiz (búsqueda hacia atrás). */
export function firstDayWithin(bankDay: number, maxBiz: number, holidays: ReadonlySet<number>): number {
  let d = bankDay;
  let n = 0;
  for (let guard = 0; guard < 400; guard++) {
    // Al retroceder la venta un día, el día `d` pasa a contar dentro de (venta, banco].
    const add = isBusinessDay(d, holidays) ? 1 : 0;
    if (n + add > maxBiz) break;
    n += add;
    d -= 1;
  }
  return d;
}
