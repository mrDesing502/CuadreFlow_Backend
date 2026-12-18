import type { Rng } from './prng.js';

/** Clientes ficticios y ruido de referencias bancarias (03 §8.1). */

const COMPANY_TYPES = [
  'Distribuidora', 'Comercial', 'Ferretería', 'Farmacia', 'Inversiones', 'Servicios', 'Corporación',
  'Agropecuaria', 'Librería', 'Panadería', 'Importadora', 'Transportes',
];
const COMPANY_NAMES = [
  'El Sol', 'La Esperanza', 'San José', 'Los Álamos', 'El Progreso', 'Santa Ana', 'La Bendición', 'El Roble',
  'Las Flores', 'San Miguel', 'Monte María', 'El Quetzal', 'La Fe', 'Del Valle', 'Altamira', 'Las Américas',
  'San Cristóbal', 'El Mirador', 'La Montaña', 'Santa Lucía',
];
const COMPANY_SUFFIXES: readonly (readonly [string, number])[] = [
  ['', 3],
  [', S.A.', 3],
  [' S.A.', 2],
  [', Ltda.', 1],
];
const FIRST = [
  'Juan', 'María', 'José', 'Ana', 'Carlos', 'Luis', 'Sofía', 'Pedro', 'Lucía', 'Jorge', 'Andrea', 'Miguel',
  'Gabriela', 'Óscar', 'Rosa', 'Fernando', 'Mónica', 'Héctor',
];
const LAST = [
  'Pérez', 'López', 'García', 'Hernández', 'Gómez', 'Martínez', 'Rodríguez', 'Morales', 'Castillo', 'Méndez',
  'Ramírez', 'Juárez', 'Cifuentes', 'Barrios', 'Orellana', 'Estrada', 'Godínez', 'Ochoa',
];

/** Banco: mayúsculas sin tildes ni puntuación rara (como imprimen los extractos). */
export function bankText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export interface Customer {
  /** Como lo escribe el comercio (con tildes, mayúsculas/minúsculas). */
  name: string;
  kind: 'company' | 'person';
}

/** Cartera de clientes (nombres repetidos a propósito: las transferencias recurrentes existen). */
export function customerPool(rng: Rng, size: number): Customer[] {
  const seen = new Set<string>();
  const out: Customer[] = [];
  for (let attempts = 0; out.length < size && attempts < size * 20; attempts++) {
    let c: Customer;
    if (rng.chance(0.6)) {
      c = { name: `${rng.pick(COMPANY_TYPES)} ${rng.pick(COMPANY_NAMES)}${rng.weighted(COMPANY_SUFFIXES)}`, kind: 'company' };
    } else {
      const second = rng.chance(0.4) ? ` ${rng.pick(FIRST)}` : '';
      c = { name: `${rng.pick(FIRST)}${second} ${rng.pick(LAST)} ${rng.pick(LAST)}`, kind: 'person' };
    }
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    out.push(c);
  }
  return out;
}

const ABBREV: Record<string, string> = {
  DISTRIBUIDORA: 'DISTRIB',
  COMERCIAL: 'COMERC',
  FERRETERIA: 'FERRET',
  FARMACIA: 'FCIA',
  INVERSIONES: 'INV',
  SERVICIOS: 'SERV',
  CORPORACION: 'CORP',
  AGROPECUARIA: 'AGROP',
  LIBRERIA: 'LIB',
  PANADERIA: 'PANAD',
  IMPORTADORA: 'IMPORT',
  TRANSPORTES: 'TRANSP',
  SAN: 'SN',
  SANTA: 'STA',
};

/** Abreviaturas de banco: empresas pierden letras y sufijos; personas quedan con iniciales. */
export function abbreviate(upper: string, kind: Customer['kind']): string {
  const tokens = upper.replace(/[.,]/g, ' ').split(/\s+/).filter(Boolean);
  if (kind === 'person') {
    // "JUAN CARLOS PEREZ LOPEZ" → "J C PEREZ LOPEZ" (los dos últimos son apellidos).
    return tokens.map((t, i) => (i < tokens.length - 2 ? t.charAt(0) : t)).join(' ');
  }
  return tokens
    .filter((t) => t !== 'S' && t !== 'A' && t !== 'LTDA')
    .map((t) => ABBREV[t] ?? t)
    .join(' ');
}

/** Un error tipográfico: cambia una letra o intercambia dos vecinas (nunca toca dígitos). */
export function typo(rng: Rng, s: string): string {
  const letters: number[] = [];
  for (let i = 0; i < s.length; i++) if (/[A-Z]/.test(s.charAt(i))) letters.push(i);
  if (letters.length < 2) return s;
  const i = rng.pick(letters);
  const chars = s.split('');
  const next = chars[i + 1];
  if (rng.chance(0.5) && next !== undefined && /[A-Z]/.test(next)) {
    chars[i + 1] = chars[i] ?? '';
    chars[i] = next;
  } else {
    chars[i] = String.fromCharCode(65 + ((s.charCodeAt(i) - 65 + rng.int(1, 25)) % 26));
  }
  return chars.join('');
}
