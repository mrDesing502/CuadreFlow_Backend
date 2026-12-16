import { describe, expect, it } from 'vitest';
import { businessLag, firstDayWithin, lastDayWithin, weekday } from '../calendar.js';
import { parseCardInfo } from '../cardInfo.js';
import { ADJ, amountS, baseScore, finalScore, makeParts } from '../score.js';
import { DEFAULT_ENGINE_SETTINGS } from '../settings.js';
import { boundedSubsetSum } from '../subsetSum.js';
import { fuzzyRef, jaro, jaroWinkler, tokenSet } from '../text/similarity.js';
import { D } from './helpers.js';

describe('Jaro-Winkler propio (03 §4.1)', () => {
  it('coincide con los valores de referencia (talisman / Winkler 1990)', () => {
    expect(jaro('MARTHA', 'MARHTA')).toBeCloseTo(0.9444, 4);
    expect(jaroWinkler('MARTHA', 'MARHTA')).toBeCloseTo(0.9611, 4);
    expect(jaroWinkler('DWAYNE', 'DUANE')).toBeCloseTo(0.84, 4);
    expect(jaroWinkler('DIXON', 'DICKSONX')).toBeCloseTo(0.8133, 4);
  });

  it('casos borde: vacías, idénticas, sin coincidencias', () => {
    expect(jaro('', 'ABC')).toBe(0);
    expect(jaro('ABC', 'ABC')).toBe(1);
    expect(jaro('ABC', 'XYZ')).toBe(0);
  });

  it('el bonus de prefijo solo se aplica por encima del umbral de boost (0.7)', () => {
    const j = jaro('ABCDXYZQ', 'ABQWERTY');
    expect(j).toBeLessThan(0.7);
    expect(jaroWinkler('ABCDXYZQ', 'ABQWERTY')).toBe(j);
  });
});

describe('token-set y similitud de referencias', () => {
  it('orden, abreviaturas, truncado e iniciales cuentan como el mismo nombre', () => {
    expect(tokenSet(['SOL', 'DISTRIBUIDORA'], ['DISTRIBUIDORA', 'SOL'])).toBe(1);
    expect(tokenSet(['DISTRIB', 'SOL'], ['DISTRIBUIDORA', 'SOL'])).toBe(1);
    expect(tokenSet(['DISTRI'], ['DISTRIBUIDORA', 'AMERICAS'])).toBe(1);
    expect(tokenSet(['J', 'L', 'PEREZ'], ['JOSE', 'LUIS', 'PEREZ'])).toBe(1);
  });

  it('nombres distintos con una palabra común quedan en 0.5; un token corto solo vale la mitad', () => {
    expect(tokenSet(['INVERSIONES', 'ALTAMIRA'], ['INVERSIONES', 'ESPERANZA'])).toBe(0.5);
    expect(tokenSet(['SOL'], ['SOL', 'MAR'])).toBe(0.5);
    expect(tokenSet([], ['SOL'])).toBe(0);
  });

  it('fuzzyRef = 0.6·JW + 0.4·token-set, en [0, 1]', () => {
    const f = fuzzyRef('DISTRIB SOL', ['DISTRIB', 'SOL'], 'DISTRIBUIDORA SOL', ['DISTRIBUIDORA', 'SOL']);
    expect(f).toBeGreaterThan(0.9);
    expect(f).toBeLessThanOrEqual(1);
    expect(fuzzyRef('', [], 'SOL', ['SOL'])).toBe(0);
  });
});

describe('score (03 §3)', () => {
  const w = DEFAULT_ENGINE_SETTINGS.weights;
  it('casos de referencia de 03 §3.3', () => {
    // Monto exacto, mismo día, sin referencia, único: 45 + 20 + 12.5 + 10 + 5 = 92.5 → auto.
    const a = makeParts(w, { amount: [1, ''], date: [1, ''], reference: [0.5, ''], commission: [1, ''] });
    expect(baseScore(a) + 5).toBe(92.5);
    expect(finalScore(baseScore(a), [ADJ.unique])).toBe(93);
    // 3 días después, otro candidato igual: 45 + 12 + 12.5 + 10 − 10 = 69.5 → sugerido.
    const b = makeParts(w, { amount: [1, ''], date: [0.6, ''], reference: [0.5, ''], commission: [1, ''] });
    expect(finalScore(baseScore(b), [ADJ.ambiguous])).toBe(70);
    // Boleta idéntica, monto fuera de tolerancia: 0 + 20 + 25 + 10 = 55 → nunca automático.
    const c = makeParts(w, { amount: [0, ''], date: [1, ''], reference: [1, ''], commission: [1, ''] });
    expect(finalScore(baseScore(c), [])).toBe(55);
  });

  it('sMonto: 1 hasta 1 centavo por componente, lineal hasta la tolerancia, 0 fuera', () => {
    expect(amountS(0, 1, 100)).toBe(1);
    expect(amountS(3, 3, 3)).toBe(1);
    expect(amountS(50.5, 1, 100)).toBeCloseTo(0.5, 5);
    expect(amountS(101, 1, 100)).toBe(0);
  });

  it('el score se acota a [0, 100] y el breakdown guarda puntos por componente', () => {
    const p = makeParts(w, { amount: [1, 'x'], date: [1, ''], reference: [1, ''], commission: [1, ''] });
    expect(finalScore(baseScore(p), [ADJ.unique])).toBe(100);
    expect(p.amount).toEqual({ weight: 45, s: 1, points: 45, detail: 'x' });
  });
});

describe('subset-sum acotado (03 §5)', () => {
  const opts = { minItems: 2, maxItems: 5, nodeBudget: 50_000, maxSolutions: 2 };
  it('encuentra pares (atajo k=2) y tríos (DFS) exactos', () => {
    expect(boundedSubsetSum([500, 300, 210, 40], 540, 0, opts).solutions).toEqual([[0, 3]]);
    expect(boundedSubsetSum([700, 400, 250, 120], 1220, 0, opts).solutions).toEqual([[0, 1, 3]]);
  });

  it('respeta la tolerancia y el máximo de ítems', () => {
    expect(boundedSubsetSum([500, 300], 801, 1, opts).solutions).toHaveLength(1);
    expect(boundedSubsetSum([500, 300], 802, 1, opts).solutions).toHaveLength(0);
    const ones = [100, 100, 100, 100, 100, 100];
    expect(boundedSubsetSum(ones, 600, 0, { ...opts, maxItems: 5 }).solutions).toHaveLength(0);
  });

  it('se detiene en la segunda solución (ambigua) y marca el presupuesto agotado', () => {
    expect(boundedSubsetSum([300, 200, 200, 100], 500, 0, opts).solutions).toHaveLength(2);
    const many = Array.from({ length: 40 }, (_, i) => 1000 - i);
    // Sin solución (3 ítems suman < 3000 y 4 ya pasan de 3850): la DFS recorre hasta agotar.
    const r = boundedSubsetSum(many, 3500, 0, { ...opts, nodeBudget: 100 });
    expect(r.exhausted).toBe(true);
    expect(r.nodes).toBeLessThanOrEqual(101 + many.length);
  });

  it('exige valores de mayor a menor', () => {
    expect(() => boundedSubsetSum([1, 2], 3, 0, opts)).toThrow();
  });
});

describe('calendario y tarjeta', () => {
  it('días hábiles: el fin de semana no cuenta', () => {
    expect(weekday(0)).toBe(4); // 1970-01-01 fue jueves
    expect(weekday(D(2))).toBe(1); // lunes 2/11/2026
    expect(businessLag(D(6), D(9), new Set())).toBe(1); // viernes → lunes
    expect(businessLag(D(5), D(4), new Set())).toBe(-1);
    expect(firstDayWithin(D(9), 1, new Set())).toBe(D(6));
    expect(lastDayWithin(D(6), 1, new Set())).toBe(D(9)); // viernes + 1 hábil = lunes
  });

  it('tipo de tarjeta y cuotas desde la descripción', () => {
    expect(parseCardInfo('Tarjeta VisaNet Crédito 3 cuotas Aut. 123456')).toEqual({ cardType: 'credit', installments: 3 });
    expect(parseCardInfo('Tarjeta BAC Débito')).toEqual({ cardType: 'debit', installments: 1 });
    expect(parseCardInfo('Tarjeta')).toEqual({ cardType: null, installments: 1 });
  });
});
