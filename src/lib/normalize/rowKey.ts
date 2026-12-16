/**
 * `rowKey` (03 §1, §8.1): id estable de una fila = lado + fila física del archivo
 * (`bank:r12`, `sales:r7`). Se deriva de `transactions.source` + `transactions.rowNo`
 * (línea del CSV o atributo `r` de la fila xlsx, 1-based; el encabezado es la fila 1),
 * así que no se guarda aparte. El ground truth del demo usa este formato y el
 * `npm run accuracy` (F3) cruza por `(importId, rowKey)`.
 */
export type RowSource = 'bank' | 'sales';

export function rowKey(source: RowSource, rowNo: number): string {
  return `${source}:r${rowNo}`;
}

const RE_ROW_KEY = /^(bank|sales):r(\d{1,9})$/;

export function parseRowKey(key: string): { source: RowSource; rowNo: number } | null {
  const m = RE_ROW_KEY.exec(key);
  if (!m) return null;
  return { source: m[1] as RowSource, rowNo: Number(m[2]) };
}
