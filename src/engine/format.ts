import { dayToIso } from '../lib/normalize/dates.js';

/** Textos de motivos y breakdown (03 §3.2, §7): montos "Q1,234.50" y fechas dd/mm/aaaa. */

export function formatQ(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const int = String(Math.trunc(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}Q${int}.${String(abs % 100).padStart(2, '0')}`;
}

export function formatDay(day: number): string {
  const [y, m, d] = dayToIso(day).split('-');
  return `${d}/${m}/${y}`;
}

export function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(2)} %`;
}
