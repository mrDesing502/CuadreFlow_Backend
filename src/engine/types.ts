import type { Channel } from '../lib/normalize/reference.js';
import type { CardType } from '../lib/fees/commissions.js';
import type { EngineSettings } from './settings.js';

/**
 * Tipos del motor de matching (03). El motor es PURO: recibe filas ya normalizadas y devuelve
 * matches y alertas; no sabe nada de Mongo, colas ni HTTP.
 */

export type Side = 'bank' | 'sales';

/** Fila normalizada tal como la necesita el motor (proyección de `transactions`). */
export interface EngineTx {
  /** ObjectId en hexadecimal. */
  id: string;
  /** Orden estable (desempates y cortes de caja): import + fila física. */
  importId: string;
  rowNo: number;
  /** Días desde 1970-01-01. */
  day: number;
  /** Centavos con signo: + entra al comercio, − sale. */
  amountCents: number;
  currency: string;
  channel: Channel;
  processor: string | null;
  /** Tipo de tarjeta y cuotas, si la venta lo indica (03 §6.3). */
  cardType: CardType | null;
  installments: number;
  refText: string;
  refNums: readonly string[];
  refSig: string;
  /** Duplicado de otra fila (P0): id del original o '' si no se conoce. `undefined` = no es duplicado. */
  dupOf?: string;
  outOfPeriod?: boolean;
  /** Pendiente arrastrado del período anterior (`carriedFromTxId`): su `day` anterior al inicio es esperado. */
  carried?: boolean;
}

/** Alias aprendido (03 §4.3): firma de texto del banco ↔ firma de texto de ventas. */
export interface AliasPair {
  bankSig: string;
  salesSig: string;
}

/** Decisión manual de una corrida anterior que la corrida nueva hereda (02 §4.4). */
export interface InheritedDecision {
  matchId: string;
  status: 'confirmed' | 'rejected';
  bankIds: string[];
  salesIds: string[];
}

export interface EngineInput {
  bank: EngineTx[];
  sales: EngineTx[];
  settings: EngineSettings;
  /** Período conciliado: días [startDay, endDay). */
  period: { startDay: number; endDay: number };
  aliases?: readonly AliasPair[];
  decisions?: readonly InheritedDecision[];
}

export type PassId = 'manual' | 'P1' | 'P2' | 'P3a' | 'P3b' | 'P4' | 'P5';
export type MatchKind = '1:1' | '1:N' | 'N:1';
export type MatchStatus = 'auto' | 'suggested' | 'confirmed';

export interface ScoreComponent {
  weight: number;
  /** Similitud del componente, 0–1. */
  s: number;
  points: number;
  detail: string;
}

export interface ScoreAdjustment {
  points: number;
  reason: string;
}

/** Explicación del score (03 §3.2). */
export interface Breakdown {
  amount: ScoreComponent;
  date: ScoreComponent;
  reference: ScoreComponent;
  commission: ScoreComponent;
  adjustments: ScoreAdjustment[];
}

export interface EngineMatch {
  /** Clave determinista del par: ids de banco ordenados | ids de ventas ordenados. */
  key: string;
  pass: PassId;
  kind: MatchKind;
  status: MatchStatus;
  score: number;
  breakdown: Breakdown;
  bankIds: string[];
  salesIds: string[];
  bankAmountCents: number;
  salesAmountCents: number;
  /** Lo que el banco debía acreditar (venta, o neto tras comisión). */
  expectedCents: number;
  /** banco − esperado. */
  diffCents: number;
  currency: string;
  dayMin: number;
  /** Peor desfase banco − venta, en días calendario. */
  dayDiff: number;
  /** Pareja indistinguible de otra (mismo monto, día y canal): el orden es arbitrario (03 §2.4). */
  interchangeable: boolean;
  /** Otras soluciones encontradas (subset-sum o lote), si las hubo. */
  alternatives: number;
  inheritedFrom?: string;
}

export const ALERT_TYPES = [
  'pago_no_reportado',
  'venta_sin_cobro',
  'monto_alterado',
  'fecha_fuera_de_rango',
  'duplicado',
  'pendiente_acreditacion',
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

export const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface EngineAlert {
  type: AlertType;
  severity: Severity;
  /** 1–4, para ordenar e indexar. */
  severityRank: number;
  /** Monto absoluto afectado (la diferencia en `monto_alterado`). */
  amountCents: number;
  currency: string;
  txIds: string[];
  day: number;
  reason: { code: string; message: string; params: Record<string, string | number | boolean> };
  /** La alerta es de una transacción arrastrada del período anterior. */
  carried?: boolean;
  /** `key` del match sugerido que acompaña a la alerta (monto_alterado / fecha_fuera_de_rango). */
  matchKey?: string;
}

export type StageId = 'manual' | 'P0' | 'P1-P3a' | 'P3b' | 'P4' | 'P5' | 'leftovers';

/** Resultado de una etapa: el worker lo escribe con un bulkWrite antes de pasar a la siguiente. */
export interface StageResult {
  stage: StageId;
  matches: EngineMatch[];
  alerts: EngineAlert[];
}

export interface EngineStats {
  bankCount: number;
  salesCount: number;
  matchedByPass: Record<PassId, number>;
  autoMatches: number;
  suggestedMatches: number;
  alertsByType: Record<AlertType, number>;
  /** Cargos bancarios (débitos sin contrapartida): no son alerta (03 §2.4, P0). */
  ignoredCharges: number;
  /** Filas de banco fuera del período que quedaron libres: se concilian en su período. */
  outOfPeriodUnmatched: number;
  duplicates: number;
  /** Objetivos de P5 sin explorar por el presupuesto global (03 §5.2). */
  subsetBudgetExhausted: number;
  subsetNodes: number;
}
