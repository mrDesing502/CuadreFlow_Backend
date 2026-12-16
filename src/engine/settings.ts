import type { CommissionSettings, ProcessorSettings } from '../lib/fees/commissions.js';

/**
 * Parámetros del motor (03 §2–§7). Viven en `settings` del negocio (F4) y cada corrida guarda una
 * copia (`settingsSnapshot`) para que su resultado se pueda explicar aunque luego cambien.
 */
export interface EngineSettings {
  weights: { amount: number; date: number; reference: number; commission: number };
  thresholds: {
    /** Desde este score (y con elección mutua) el match es automático. */
    auto: number;
    /** Desde este score el match se sugiere; por debajo, no hay match. */
    suggested: number;
    /** Otra arista del mismo ítem a ≤ gap puntos = ambigua (03 §2.5). */
    ambiguityGap: number;
  };
  tolerance: {
    /** P2: tol = min(max(absCents, venta × pct), capCents). */
    absCents: number;
    pct: number;
    capCents: number;
    /** Centavos por componente redondeado (comisión, lote, subset-sum). */
    perItemCents: number;
  };
  window: {
    /** lag = banco − venta, en días. El banco casi nunca acredita antes de la venta. */
    lagMin: number;
    /** lagMax en días hábiles por canal (tarjeta: el plazo del procesador). */
    lagMaxDays: number;
    /** P4: ventana ampliada = lagMax + fuzzyExtraDays. */
    fuzzyExtraDays: number;
    /** P4: un número de referencia largo (≥ strongNumMinDigits) se busca hasta este desfase. */
    strongNumDays: number;
    strongNumMinDigits: number;
    /** Feriados (días desde 1970-01-01): no cuentan como hábiles. */
    holidays: number[];
  };
  fuzzy: {
    /** Tokens en más de esta fracción de filas de un lado (y más de `commonTokenMinCount`) no aportan. */
    commonTokenRatio: number;
    commonTokenMinCount: number;
    /** P4: solo los tokens con frecuencia ≤ rareTokenMaxDf generan candidatos. */
    rareTokenMaxDf: number;
    /** P4 sin número compartido: similitud mínima de texto para sugerir. */
    minTextSimilarity: number;
    /** P5: similitud desde la que un miembro tiene afinidad fuerte con el objetivo. */
    affinity: number;
    /**
     * Token-set por debajo del cual dos referencias con texto útil se contradicen (nombres
     * distintos, p. ej. "INVERSIONES ALTAMIRA" ↔ "INVERSIONES ESPERANZA" = 0.5): sin número
     * compartido ni alias, el par no se propone 1:1.
     */
    contradiction: number;
    /** Palabras genéricas de extracto que no identifican a nadie ("CREDITO POR TRANSFERENCIA"). */
    genericTokens: string[];
  };
  subsetSum: {
    maxItems: number;
    maxCandidates: number;
    /** Ventana de P5: banco − 3 ≤ venta ≤ banco + 1 (días hábiles hacia atrás). */
    daysBefore: number;
    daysAfter: number;
    /** Nodos de la DFS por objetivo (determinista, 03 §5.2). */
    nodeBudget: number;
    /** Nodos totales de la pasada (determinista). */
    globalNodeBudget: number;
    /** Salvavidas de reloj de la pasada (no determinista; solo si algo se sale de lo previsto). */
    wallClockMs: number;
  };
  /** Cortes de caja: un depósito de efectivo agrupa ventas consecutivas del mismo día (P5). */
  cashRuns: { enabled: boolean; maxGap: number };
  /** Umbrales de severidad por monto (03 §7.1), en centavos. */
  severity: { mediumFromCents: number; highFromCents: number; criticalFromCents: number };
  /** Canales que nunca pasan por el banco (p. ej. crédito a clientes): sin `venta_sin_cobro`. */
  nonBankChannels: string[];
  commissions: CommissionSettings;
}

const processor = (
  code: string,
  aliases: string[],
  mode: ProcessorSettings['settlement']['mode'],
  daysMax: number,
): ProcessorSettings => ({
  code,
  aliases,
  settlement: { mode, daysMin: 1, daysMax },
  // Tarifas en 0 a propósito (03 §6.1): dependen del contrato del comercio (pendiente con el cliente).
  fees: [
    { cardType: 'debit', installments: 1, pct: 0, fixedCents: 0 },
    { cardType: 'credit', installments: 1, pct: 0, fixedCents: 0 },
  ],
  defaultFee: { pct: 0, fixedCents: 0 },
  vatOnFee: { enabled: true, rate: 0.12 },
  withholdings: [],
  rounding: 'per_transaction',
});

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = {
  weights: { amount: 45, date: 20, reference: 25, commission: 10 },
  thresholds: { auto: 85, suggested: 60, ambiguityGap: 3 },
  tolerance: { absCents: 100, pct: 0.002, capCents: 2500, perItemCents: 1 },
  window: { lagMin: -1, lagMaxDays: 3, fuzzyExtraDays: 7, strongNumDays: 31, strongNumMinDigits: 6, holidays: [] },
  fuzzy: {
    commonTokenRatio: 0.05,
    commonTokenMinCount: 20,
    rareTokenMaxDf: 50,
    minTextSimilarity: 0.85,
    affinity: 0.8,
    contradiction: 0.6,
    genericTokens: ['POR', 'RECIBIDA', 'RECIBIDO', 'CREDITO', 'DEBITO', 'LIQ', 'LIQUIDACION', 'LOTE'],
  },
  subsetSum: {
    maxItems: 5,
    maxCandidates: 40,
    daysBefore: 3,
    daysAfter: 1,
    nodeBudget: 50_000,
    globalNodeBudget: 20_000_000,
    wallClockMs: 8000,
  },
  cashRuns: { enabled: true, maxGap: 1 },
  severity: { mediumFromCents: 50_000, highFromCents: 500_000, criticalFromCents: 2_500_000 },
  nonBankChannels: [],
  commissions: {
    processors: [
      processor('VISANET', ['VISANET', 'VISA NET', 'VNET'], 'daily_batch', 3),
      processor('BAC', ['BAC', 'CREDOMATIC', 'BAC CREDOMATIC'], 'per_transaction', 2),
      processor('NEONET', ['NEONET', 'NEO NET'], 'daily_batch', 2),
    ],
    feeInferenceRange: { minPct: 0.01, maxPct: 0.08 },
  },
};

/** Ajustes parciales (lo que guarda `settings`) sobre los valores por defecto, un nivel de profundidad. */
export type EngineSettingsOverrides = {
  [K in keyof EngineSettings]?: EngineSettings[K] extends unknown[]
    ? EngineSettings[K]
    : EngineSettings[K] extends object
      ? Partial<EngineSettings[K]>
      : EngineSettings[K];
};

export function mergeEngineSettings(over: EngineSettingsOverrides = {}): EngineSettings {
  const d = DEFAULT_ENGINE_SETTINGS;
  return {
    weights: { ...d.weights, ...over.weights },
    thresholds: { ...d.thresholds, ...over.thresholds },
    tolerance: { ...d.tolerance, ...over.tolerance },
    window: { ...d.window, ...over.window },
    fuzzy: { ...d.fuzzy, ...over.fuzzy },
    subsetSum: { ...d.subsetSum, ...over.subsetSum },
    cashRuns: { ...d.cashRuns, ...over.cashRuns },
    severity: { ...d.severity, ...over.severity },
    nonBankChannels: over.nonBankChannels ?? d.nonBankChannels,
    commissions: { ...d.commissions, ...over.commissions },
  };
}
