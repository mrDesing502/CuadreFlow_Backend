/**
 * Similitud de referencias (03 §4.1): Jaro-Winkler + token-set propios, sin dependencias.
 * Buffers reutilizados para no reservar memoria en el bucle caliente.
 */

let matchA = new Uint8Array(64);
let matchB = new Uint8Array(64);

function ensure(n: number) {
  if (matchA.length < n) matchA = new Uint8Array(n * 2);
  if (matchB.length < n) matchB = new Uint8Array(n * 2);
}

/** Similitud de Jaro, 0–1. Dos cadenas vacías no se parecen (0). */
export function jaro(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return 0;
  if (a === b) return 1;
  ensure(Math.max(la, lb));
  matchA.fill(0, 0, la);
  matchB.fill(0, 0, lb);
  const range = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  let m = 0;
  for (let i = 0; i < la; i++) {
    const lo = Math.max(0, i - range);
    const hi = Math.min(lb - 1, i + range);
    const c = a.charCodeAt(i);
    for (let j = lo; j <= hi; j++) {
      if (matchB[j] === 0 && b.charCodeAt(j) === c) {
        matchA[i] = 1;
        matchB[j] = 1;
        m++;
        break;
      }
    }
  }
  if (m === 0) return 0;
  let t = 0;
  let k = 0;
  for (let i = 0; i < la; i++) {
    if (matchA[i] === 0) continue;
    while (matchB[k] === 0) k++;
    if (a.charCodeAt(i) !== b.charCodeAt(k)) t++;
    k++;
  }
  t /= 2;
  return (m / la + m / lb + (m - t) / m) / 3;
}

/**
 * Jaro-Winkler estándar: bonus por prefijo común (máx. 4, p = 0.1) solo si Jaro supera el umbral
 * de boost (0.7), igual que talisman (03 §4.1).
 */
export function jaroWinkler(a: string, b: string, p = 0.1, boostThreshold = 0.7): number {
  const j = jaro(a, b);
  if (j < boostThreshold) return j;
  const max = Math.min(4, a.length, b.length);
  let l = 0;
  while (l < max && a.charCodeAt(l) === b.charCodeAt(l)) l++;
  return j + l * p * (1 - j);
}

/** Desde esta similitud JW dos tokens distintos cuentan como el mismo (abreviaturas, errores). */
export const TOKEN_MATCH_MIN = 0.85;

/**
 * Token-set (03 §4.1): intersección exacta + emparejamiento por JW ≥ 0.85 (o prefijo de ≥ 3
 * letras, típico de referencias truncadas por el banco; o inicial de una letra) de lo que resta,
 * dividido entre el lado más corto (el banco suele truncar; no se penaliza al lado corto).
 * Un solo token de menos de 4 letras es una señal débil: vale la mitad.
 */
export function tokenSet(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const A = [...new Set(a)];
  const B = [...new Set(b)];
  const [small, large] = A.length <= B.length ? [A, B] : [B, A];
  const largeSet = new Set(large);
  let hits = 0;
  const restSmall: string[] = [];
  const used = new Set<string>();
  for (const t of small) {
    if (largeSet.has(t)) {
      hits++;
      used.add(t);
    } else restSmall.push(t);
  }
  const restLarge = large.filter((t) => !used.has(t));
  const taken = new Uint8Array(restLarge.length);
  for (const t of restSmall) {
    let best = -1;
    let bestSim = 0;
    for (let j = 0; j < restLarge.length; j++) {
      if (taken[j] === 1) continue;
      const other = restLarge[j] ?? '';
      // Truncado: un fragmento de ≥ 3 letras que es prefijo del otro token cuenta como el mismo.
      const prefix = (t.length >= 3 && other.startsWith(t)) || (other.length >= 3 && t.startsWith(other));
      // Inicial: "J L PEREZ" ↔ "JOSE LUIS PEREZ".
      const initial = (t.length === 1 && other.charAt(0) === t) || (other.length === 1 && t.charAt(0) === other);
      const sim = prefix || initial ? 1 : jaroWinkler(t, other);
      if (sim > bestSim) {
        bestSim = sim;
        best = j;
      }
    }
    if (best >= 0 && bestSim >= TOKEN_MATCH_MIN) {
      taken[best] = 1;
      hits++;
    }
  }
  let sim = hits / small.length;
  if (small.length === 1 && (small[0] ?? '').length < 4) sim *= 0.5;
  return sim;
}

/** fuzzyRef = 0.6 · JW(textoA, textoB) + 0.4 · tokenSet(A, B), 0–1. */
export function fuzzyRef(textA: string, tokensA: readonly string[], textB: string, tokensB: readonly string[]): number {
  return fuzzyRefParts(textA, tokensA, textB, tokensB).sim;
}

/** fuzzyRef y su token-set por separado (el token-set decide si dos nombres se contradicen). */
export function fuzzyRefParts(
  textA: string,
  tokensA: readonly string[],
  textB: string,
  tokensB: readonly string[],
): { sim: number; tokenSet: number } {
  if (tokensA.length === 0 || tokensB.length === 0) return { sim: 0, tokenSet: 0 };
  const ts = tokenSet(tokensA, tokensB);
  return { sim: 0.6 * jaroWinkler(textA, textB) + 0.4 * ts, tokenSet: ts };
}
