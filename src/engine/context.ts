import {
  expectedNet,
  findFee,
  findProcessor,
  type CommissionSettings,
  type ProcessorSettings,
} from '../lib/fees/commissions.js';
import { businessLag, firstDayWithin } from './calendar.js';
import type { EngineSettings } from './settings.js';
import { fuzzyRefParts } from './text/similarity.js';
import type { EngineInput, EngineStats, EngineTx, Side } from './types.js';

/** Estado de un ítem durante la corrida. */
export const FREE = 0;
export const MATCHED = 1;
export const EXCLUDED = 2;

export interface Item extends EngineTx {
  side: Side;
  idx: number;
  state: number;
  /** Tokens de `refText` sin los tokens comunes del lado (no discriminan). */
  tokens: string[];
  text: string;
  /** Id del texto dentro de su lado (textos iguales comparten id): clave de la caché de similitud. */
  textId: number;
  /** Clave de orden estable: import + fila. */
  order: string;
}

/** 2^21 textos distintos por lado como máximo en la clave (más que suficiente para 50k+ filas). */
const FUZZY_KEY_STRIDE = 2 ** 21;
const FUZZY_CACHE_MAX = 2_000_000;

export const compareItems = (a: Item, b: Item): number => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0);

export interface RefScore {
  readonly s: number;
  readonly detail: string;
  /** Número compartido o alias: evidencia fuerte de que es la misma operación. */
  readonly strong: boolean;
  /** Token-set del texto (1 si no aplica): por debajo del umbral, los nombres se contradicen. */
  readonly tokenSet: number;
}

/** Un texto idéntico identifica a la contraparte, no a la operación: nunca vale lo que un número. */
export const TEXT_REF_MAX = 0.9;

export interface DateScore {
  s: number;
  detail: string;
  lag: number;
  bizLag: number;
  inWindow: boolean;
}

export interface NetOption {
  net: number;
  /** El tipo de tarjeta o el procesador se infirió (03 §6.3). */
  inferred: boolean;
  proc: ProcessorSettings;
  detail: string;
}

const pad9 = (n: number) => String(n).padStart(9, '0');

/**
 * Contexto de una corrida: ítems de ambos lados, índices en memoria (03 §2.2) y las reglas
 * compartidas por las pasadas (compatibilidad, ventana de fechas, componentes del score).
 * Los ítems emparejados no se borran de los índices: se saltan mirando `state`.
 */
export class EngineContext {
  readonly bank: Item[];
  readonly sales: Item[];
  readonly settings: EngineSettings;
  readonly holidays: ReadonlySet<number>;
  readonly period: { startDay: number; endDay: number };
  /** bankSig → firmas de ventas con alias usable. */
  readonly aliases = new Map<string, Set<string>>();
  /** Claves de pares rechazados por una persona: no se vuelven a proponer. */
  readonly rejected = new Set<string>();

  /** Ventas por día, ordenadas por monto (búsqueda binaria de rangos). */
  readonly salesByDay = new Map<number, Item[]>();
  readonly salesByNum = new Map<string, Item[]>();
  readonly bankByNum = new Map<string, Item[]>();
  /** Tokens raros de ventas (frecuencia ≤ rareTokenMaxDf) → ventas. */
  readonly salesByToken = new Map<string, Item[]>();
  readonly salesBySig = new Map<string, Item[]>();
  /** Enlaces por número largo compartido (boleta, autorización): ítem → contrapartes. */
  private readonly anchors = new Map<Item, Item[]>();

  readonly stats: EngineStats;
  private readonly procCache = new Map<string, ProcessorSettings | undefined>();
  /**
   * Los textos se repiten (clientes recurrentes): la similitud se calcula una vez por par de
   * textos. Clave numérica (id banco · 2^21 + id venta) para no crear cadenas en el camino caliente.
   */
  private readonly fuzzyCache = new Map<number, RefScore>();
  private readonly cardMaxLag: number;

  constructor(input: EngineInput) {
    this.settings = input.settings;
    this.holidays = new Set(input.settings.window.holidays);
    this.period = input.period;
    this.bank = this.buildSide('bank', input.bank);
    this.sales = this.buildSide('sales', input.sales);
    for (const a of input.aliases ?? []) {
      if (!a.bankSig || !a.salesSig) continue;
      const set = this.aliases.get(a.bankSig) ?? new Set<string>();
      set.add(a.salesSig);
      this.aliases.set(a.bankSig, set);
    }
    for (const d of input.decisions ?? []) if (d.status === 'rejected') this.rejected.add(matchKey(d.bankIds, d.salesIds));
    this.cardMaxLag = Math.max(
      input.settings.window.lagMaxDays,
      ...input.settings.commissions.processors.map((p) => p.settlement.daysMax),
    );
    this.buildIndexes();
    this.stats = {
      bankCount: this.bank.length,
      salesCount: this.sales.length,
      matchedByPass: { manual: 0, P1: 0, P2: 0, P3a: 0, P3b: 0, P4: 0, P5: 0 },
      autoMatches: 0,
      suggestedMatches: 0,
      alertsByType: {
        pago_no_reportado: 0,
        venta_sin_cobro: 0,
        monto_alterado: 0,
        fecha_fuera_de_rango: 0,
        duplicado: 0,
        pendiente_acreditacion: 0,
      },
      ignoredCharges: 0,
      outOfPeriodUnmatched: 0,
      duplicates: 0,
      subsetBudgetExhausted: 0,
      subsetNodes: 0,
    };
  }

  private buildSide(side: Side, txs: readonly EngineTx[]): Item[] {
    // Orden estable independiente del orden en que llegaron las filas (determinismo, 03 §0).
    const items: Item[] = txs.map((t) => ({
      ...t,
      side,
      idx: 0,
      state: FREE,
      tokens: [],
      text: '',
      textId: 0,
      order: `${t.importId}:${pad9(t.rowNo)}:${t.id}`,
    }));
    items.sort(compareItems);
    const df = new Map<string, number>();
    for (const it of items) {
      for (const tok of new Set(it.refText.split(' '))) if (tok) df.set(tok, (df.get(tok) ?? 0) + 1);
    }
    const f = this.settings.fuzzy;
    const limit = Math.max(f.commonTokenRatio * items.length, f.commonTokenMinCount);
    const generic = new Set(f.genericTokens);
    const textIds = new Map<string, number>();
    items.forEach((it, i) => {
      it.idx = i;
      const toks = it.refText.split(' ').filter((t) => t && !generic.has(t) && (df.get(t) ?? 0) <= limit);
      // Solo fragmentos de 1–2 letras (referencia truncada): no hay texto útil.
      it.tokens = toks.some((t) => t.length > 2) ? toks : [];
      it.text = it.tokens.join(' ');
      let id = textIds.get(it.text);
      if (id === undefined) textIds.set(it.text, (id = textIds.size));
      it.textId = id;
    });
    if (side === 'sales') {
      for (const it of items) {
        for (const tok of new Set(it.tokens)) {
          if ((df.get(tok) ?? 0) > f.rareTokenMaxDf) continue;
          push(this.salesByToken, tok, it);
        }
      }
    }
    return items;
  }

  private buildIndexes() {
    for (const s of this.sales) {
      push(this.salesByDay, s.day, s);
      for (const n of s.refNums) push(this.salesByNum, n, s);
      if (s.refSig) push(this.salesBySig, s.refSig, s);
    }
    for (const list of this.salesByDay.values()) list.sort((a, b) => a.amountCents - b.amountCents || compareItems(a, b));
    for (const b of this.bank) for (const n of b.refNums) push(this.bankByNum, n, b);
    const w = this.settings.window;
    for (const b of this.bank) {
      for (const n of b.refNums) {
        if (n.length < w.strongNumMinDigits) continue;
        for (const s of this.salesByNum.get(n) ?? []) {
          const lag = b.day - s.day;
          if (lag < w.lagMin - w.fuzzyExtraDays || lag > w.strongNumDays) continue;
          push(this.anchors, b, s);
          push(this.anchors, s, b);
        }
      }
    }
  }

  /**
   * El ítem comparte un número largo (boleta, autorización) con OTRA fila libre: esa es su pareja
   * aunque el monto o la fecha no cuadren (P4 lo decidirá). Una arista sin referencia fuerte no
   * debe llevárselo antes.
   */
  anchoredElsewhere(x: Item, partner: Item): boolean {
    for (const o of this.anchors.get(x) ?? []) if (o !== partner && o.state === FREE) return true;
    return false;
  }

  // ── Reglas compartidas ───────────────────────────────────────────────────

  processorOf(code: string | null | undefined): ProcessorSettings | undefined {
    if (!code) return undefined;
    if (!this.procCache.has(code)) this.procCache.set(code, findProcessor(this.settings.commissions, code));
    return this.procCache.get(code);
  }

  /** Mismo signo, misma moneda, canal y procesador compatibles (o desconocidos). */
  compatible(b: Item, s: Item): boolean {
    if (b.currency !== s.currency) return false;
    if (b.amountCents > 0 !== s.amountCents > 0) return false;
    if (b.channel !== 'unknown' && s.channel !== 'unknown' && b.channel !== s.channel) return false;
    if (b.processor && s.processor && b.processor !== s.processor) return false;
    return true;
  }

  /** lagMax en días hábiles para el par: tarjeta = plazo del procesador; resto = ventana general. */
  lagMax(b: Item, s: Item): number {
    if (s.channel === 'card' || b.channel === 'card') {
      const proc = this.processorOf(s.processor ?? b.processor);
      return proc ? proc.settlement.daysMax : this.cardMaxLag;
    }
    return this.settings.window.lagMaxDays;
  }

  /** Máximo lagMax posible para un abono (para acotar los días a recorrer). */
  maxLagForBank(b: Item): number {
    if (b.channel === 'card') {
      const proc = this.processorOf(b.processor);
      return proc ? proc.settlement.daysMax : this.cardMaxLag;
    }
    return b.channel === 'unknown' ? this.cardMaxLag : this.settings.window.lagMaxDays;
  }

  /** Primer día de venta posible para un abono con `maxBiz` días hábiles de desfase. */
  firstSaleDay(bankDay: number, maxBiz: number): number {
    return firstDayWithin(bankDay, maxBiz, this.holidays);
  }

  bizLag(saleDay: number, bankDay: number): number {
    return businessLag(saleDay, bankDay, this.holidays);
  }

  /** sFecha (03 §3.1) en días hábiles. Tarjeta con plazo configurado: dentro del plazo = 1. */
  dateScore(b: Item, s: Item, lagMaxOverride?: number): DateScore {
    const lag = b.day - s.day;
    const bizLag = this.bizLag(s.day, b.day);
    const lagMax = lagMaxOverride ?? this.lagMax(b, s);
    const inWindow = lag >= this.settings.window.lagMin && bizLag <= lagMax;
    if (!inWindow) {
      const detail = lag < this.settings.window.lagMin
        ? `El banco acreditó ${-lag} días antes de la venta`
        : `Acreditado ${lag} días después (máximo esperado ${lagMax} hábiles)`;
      return { s: 0, detail, lag, bizLag, inWindow };
    }
    const proc = s.channel === 'card' || b.channel === 'card' ? this.processorOf(s.processor ?? b.processor) : undefined;
    if (proc && bizLag >= Math.min(1, proc.settlement.daysMin) && bizLag <= proc.settlement.daysMax) {
      return { s: 1, detail: `Acreditado en el plazo de ${proc.code} (${bizLag} días hábiles)`, lag, bizLag, inWindow };
    }
    let v: number;
    if (bizLag <= 1) v = 1;
    else if (bizLag === 2) v = 0.8;
    else if (bizLag === 3) v = 0.6;
    else v = 0.4;
    const detail =
      lag < 0 ? 'Acreditado 1 día antes de la venta' : lag === 0 ? 'Mismo día' : `Acreditado ${bizLag} días hábiles después`;
    return { s: v, detail, lag, bizLag, inWindow };
  }

  sharedNum(b: Item, s: Item): string | null {
    for (const n of b.refNums) if (s.refNums.includes(n)) return n;
    return null;
  }

  hasAlias(b: Item, s: Item): boolean {
    if (!b.refSig || !s.refSig) return false;
    return this.aliases.get(b.refSig)?.has(s.refSig) ?? false;
  }

  /** sRef (03 §3.1): número compartido 1 · alias 0.95 · fuzzy · sin referencia 0.5. */
  refScore(b: Item, s: Item): RefScore {
    const num = this.sharedNum(b, s);
    if (num) return { s: 1, detail: `Número ${num} en ambos lados`, strong: true, tokenSet: 1 };
    if (this.hasAlias(b, s)) {
      return { s: 0.95, detail: `Alias aprendido "${b.refSig}" ↔ "${s.refSig}"`, strong: true, tokenSet: 1 };
    }
    if (b.tokens.length === 0 || s.tokens.length === 0) {
      const detail = b.tokens.length === 0 ? 'El banco no trae referencia útil' : 'La venta no trae referencia útil';
      return { s: 0.5, detail, strong: false, tokenSet: 1 };
    }
    const key = b.textId * FUZZY_KEY_STRIDE + s.textId;
    const cached = s.textId < FUZZY_KEY_STRIDE ? this.fuzzyCache.get(key) : undefined;
    if (cached) return cached;
    const f = fuzzyRefParts(b.text, b.tokens, s.text, s.tokens);
    const out: RefScore = {
      s: Math.min(TEXT_REF_MAX, f.sim),
      detail: `Similitud de texto ${Math.round(f.sim * 100)} % ("${b.text}" ↔ "${s.text}")`,
      strong: false,
      tokenSet: f.tokenSet,
    };
    if (s.textId < FUZZY_KEY_STRIDE && this.fuzzyCache.size < FUZZY_CACHE_MAX) this.fuzzyCache.set(key, out);
    return out;
  }

  /**
   * Las dos referencias traen texto útil y no se parecen (nombres distintos), sin número
   * compartido ni alias: evidencia en contra de que sea la misma operación.
   */
  contradicts(b: Item, s: Item, ref: RefScore): boolean {
    return !ref.strong && b.tokens.length > 0 && s.tokens.length > 0 && ref.tokenSet < this.settings.fuzzy.contradiction;
  }

  /**
   * La referencia confirma la identidad: número, alias o texto parecido con al menos dos tokens
   * de cada lado (un fragmento truncado como "PANA" no distingue entre clientes).
   */
  confirms(b: Item, s: Item, ref: RefScore): boolean {
    if (ref.strong) return true;
    return ref.s >= Math.min(TEXT_REF_MAX, this.settings.fuzzy.affinity) && Math.min(b.tokens.length, s.tokens.length) >= 2;
  }

  /** Tolerancia de P2 para una venta (03 §2.4). */
  tolFor(saleAbs: number): number {
    const t = this.settings.tolerance;
    return Math.min(Math.max(t.absCents, Math.round(saleAbs * t.pct)), t.capCents);
  }

  /** ¿El procesador tiene tarifas configuradas? Si no, se permite inferir la tasa (03 §6.3). */
  feesConfigured(proc: ProcessorSettings | undefined): boolean {
    if (!proc) return false;
    return [...proc.fees, proc.defaultFee].some((f) => f.pct > 0 || f.fixedCents > 0);
  }

  /** Netos posibles de una venta con tarjeta: su tarifa exacta o, si falta el tipo, todas. */
  netOptions(s: Item, bankProcessor: string | null): NetOption[] {
    const procs: ProcessorSettings[] = [];
    const known = this.processorOf(s.processor ?? bankProcessor);
    if (known) procs.push(known);
    else procs.push(...this.settings.commissions.processors);
    const out: NetOption[] = [];
    for (const proc of procs) {
      const inferredProc = !known;
      if (s.cardType) {
        const fee = findFee(proc, s.cardType, s.installments);
        out.push({ net: expectedNet(s.amountCents, proc, fee).net, inferred: inferredProc, proc, detail: feeDetail(proc, fee) });
      } else {
        for (const fee of [...proc.fees, proc.defaultFee]) {
          out.push({ net: expectedNet(s.amountCents, proc, fee).net, inferred: true, proc, detail: feeDetail(proc, fee) });
        }
      }
    }
    return out;
  }

  /** Neto de una venta para un lote: su tarifa (o la por defecto si falta el tipo). */
  batchNet(s: Item, proc: ProcessorSettings): { net: number; inferred: boolean } {
    const fee = s.cardType ? findFee(proc, s.cardType, s.installments) : proc.defaultFee;
    return { net: expectedNet(s.amountCents, proc, fee).net, inferred: !s.cardType };
  }

  /** Tasa efectiva máxima configurada (comisión + IVA + retenciones), para acotar rangos. */
  maxEffectiveRate(commissions: CommissionSettings = this.settings.commissions): number {
    let max = commissions.feeInferenceRange.maxPct;
    for (const p of commissions.processors) {
      const w = p.withholdings.filter((x) => x.enabled).reduce((t, x) => t + x.rate, 0);
      for (const f of [...p.fees, p.defaultFee]) {
        max = Math.max(max, f.pct * (1 + (p.vatOnFee.enabled ? p.vatOnFee.rate : 0)) + w);
      }
    }
    return Math.min(max, 0.5);
  }

  maxFixedCents(): number {
    let max = 0;
    for (const p of this.settings.commissions.processors) {
      for (const f of [...p.fees, p.defaultFee]) max = Math.max(max, Math.ceil(f.fixedCents * 1.2));
    }
    return max;
  }
}

function feeDetail(proc: ProcessorSettings, fee: { pct: number; fixedCents: number }): string {
  const pct = `${(fee.pct * 100).toFixed(2)} %`;
  const fixed = fee.fixedCents ? ` + Q${(fee.fixedCents / 100).toFixed(2)}` : '';
  const vat = proc.vatOnFee.enabled ? ` + IVA ${Math.round(proc.vatOnFee.rate * 100)} %` : '';
  return `${proc.code} ${pct}${fixed}${vat}`;
}

export function push<K, V>(map: Map<K, V[]>, key: K, v: V) {
  const list = map.get(key);
  if (list) list.push(v);
  else map.set(key, [v]);
}

/** Clave determinista de un match (ids ordenados de cada lado). */
export function matchKey(bankIds: readonly string[], salesIds: readonly string[]): string {
  return `${[...bankIds].sort().join(',')}|${[...salesIds].sort().join(',')}`;
}

/** Primer índice de `list` (ordenada por monto) con monto ≥ `min`. */
export function lowerBound(list: readonly Item[], min: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((list[mid]?.amountCents ?? 0) < min) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
