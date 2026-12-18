/**
 * Subset-sum acotado (03 §5.1): DFS con poda sobre valores positivos ordenados de mayor a menor,
 * máximo `maxItems` ítems y presupuesto de nodos (determinista: mismo input, mismo resultado en
 * cualquier máquina). Se detiene al encontrar `maxSolutions` soluciones: con dos ya se sabe que
 * es ambigua.
 */

export interface SubsetOptions {
  minItems: number;
  maxItems: number;
  nodeBudget: number;
  maxSolutions: number;
}

export interface SubsetResult {
  /** Índices (sobre `values`) de cada solución, en el orden en que se encontraron. */
  solutions: number[][];
  nodes: number;
  /** Se agotó el presupuesto antes de terminar la búsqueda. */
  exhausted: boolean;
}

export function boundedSubsetSum(values: readonly number[], target: number, tol: number, opts: SubsetOptions): SubsetResult {
  const n = values.length;
  for (let i = 1; i < n; i++) {
    if ((values[i] ?? 0) > (values[i - 1] ?? 0)) throw new Error('boundedSubsetSum: values debe ir de mayor a menor');
  }
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = (pre[i] ?? 0) + (values[i] ?? 0);
  const topSum = (i: number, r: number) => (pre[Math.min(n, i + r)] ?? 0) - (pre[i] ?? 0);

  const res: SubsetResult = { solutions: [], nodes: 0, exhausted: false };
  const lo = target - tol;
  const hi = target + tol;
  const chosen: number[] = [];
  let stop = false;

  // Atajo k = 2 (03 §5.1 paso 6): dos punteros sobre la lista ordenada, O(n).
  if (opts.minItems <= 2 && opts.maxItems >= 2) {
    let i = 0;
    let j = n - 1;
    while (i < j && !stop) {
      res.nodes++;
      const s = (values[i] ?? 0) + (values[j] ?? 0);
      if (s > hi) i++;
      else if (s < lo) j--;
      else {
        // Todas las parejas (i, j') con j' ≤ j que sigan en rango.
        for (let k = j; k > i && !stop; k--) {
          const s2 = (values[i] ?? 0) + (values[k] ?? 0);
          if (s2 < lo) break;
          if (s2 <= hi) {
            res.solutions.push([i, k]);
            if (res.solutions.length >= opts.maxSolutions) stop = true;
          }
        }
        i++;
      }
    }
  }
  if (opts.minItems <= 1) {
    for (let i = 0; i < n && !stop; i++) {
      const v = values[i] ?? 0;
      if (v >= lo && v <= hi) {
        res.solutions.push([i]);
        if (res.solutions.length >= opts.maxSolutions) stop = true;
      }
    }
  }
  const minDfs = Math.max(3, opts.minItems);
  if (opts.maxItems < minDfs || stop) return res;

  const dfs = (start: number, sum: number) => {
    for (let j = start; j < n; j++) {
      if (stop) return;
      if (++res.nodes > opts.nodeBudget) {
        res.exhausted = true;
        stop = true;
        return;
      }
      const depth = chosen.length;
      // Ni tomando los más grandes que quedan se llega: tampoco con los siguientes (más chicos).
      if (sum + topSum(j, opts.maxItems - depth) < lo) return;
      const s2 = sum + (values[j] ?? 0);
      if (s2 > hi) continue; // demasiado grande: probar el siguiente, que es menor
      chosen.push(j);
      if (s2 >= lo && chosen.length >= minDfs) {
        res.solutions.push([...chosen]);
        if (res.solutions.length >= opts.maxSolutions) stop = true;
      }
      if (!stop && chosen.length < opts.maxItems) dfs(j + 1, s2);
      chosen.pop();
    }
  };
  dfs(0, 0);
  return res;
}
