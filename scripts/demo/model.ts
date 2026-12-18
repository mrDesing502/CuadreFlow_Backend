import { expectedNet, findFee, findProcessor, type CardType, type CommissionSettings } from '../../src/lib/fees/commissions.js';
import { ymdToDay } from '../../src/lib/normalize/dates.js';
import { rowKey } from '../../src/lib/normalize/rowKey.js';
import { DEMO_COMMISSIONS, DIFFICULTY_PRESETS, type DemoConfig, type Difficulty, type SeededErrorType } from './config.js';
import { abbreviate, bankText, customerPool, typo, type Customer } from './names.js';
import { Rng } from './prng.js';

/**
 * Generador demo (03 §8.1), lógica pura: semilla → filas de banco, filas de ventas y verdad
 * conocida (`ground-truth.json`). Sin I/O, sin `Math.random`, sin `Date.now`.
 *
 * Primero se generan las ventas, luego el banco se DERIVA de ellas (1:1, 1:N, N:1, lotes de
 * tarjeta) y al final se siembran los errores. Las filas se ordenan por fecha y se numeran
 * como las numera el normalizador de F1 (`rowNo`: la fila 1 es el encabezado).
 */

export const GENERATOR_VERSION = 'cuadreflow-demo@1';
export const BANK_FILE = 'banco.csv';
export const SALES_FILE = 'ventas.xlsx';

export interface GenerateOptions {
  seed: number;
  sales: number;
  difficulty: Difficulty;
  /** Período "YYYY-MM" de las ventas. */
  period: string;
}

type Channel = 'cash' | 'card' | 'transfer';
type Processor = 'VISANET' | 'BAC' | 'NEONET';

export interface SaleRow {
  rowNo: number;
  day: number;
  reference: string;
  description: string;
  amountCents: number;
  currency: 'GTQ';
}

export interface BankRow {
  rowNo: number;
  day: number;
  description: string;
  reference: string;
  /** Con signo: + crédito (abono), − débito (cargo). */
  amountCents: number;
}

export type GroupKind = '1:1' | '1:N' | 'N:1' | 'batch';

export interface TruthGroup {
  id: string;
  kind: GroupKind;
  channel: Channel;
  processor?: Processor;
  bank: string[];
  sales: string[];
  /** Tarjeta: Σ ventas − Σ banco (comisión + IVA de la comisión, 03 §6.2). */
  feeCents?: number;
  /** 1:1 con otro grupo del mismo día, canal y monto: indistinguibles salvo por referencia (03 §8.2). */
  interchangeable?: boolean;
}

export interface TruthError {
  type: SeededErrorType;
  bank: string[];
  sales: string[];
  /** monto_alterado: banco − esperado. */
  deltaCents?: number;
  /** fecha_fuera_de_rango: días entre la venta y el abono. */
  lagDays?: number;
  /** duplicado: fila original de la que la del error es copia. */
  of?: string;
}

export interface GroundTruth {
  generator: string;
  seed: number;
  difficulty: Difficulty;
  period: string;
  files: { bank: string; sales: string };
  rowKeyFormat: string;
  commissions: CommissionSettings;
  groups: TruthGroup[];
  errors: TruthError[];
  ignorable: string[];
  stats: {
    salesRows: number;
    bankRows: number;
    groupsByKind: Record<GroupKind, number>;
    errorsByType: Record<SeededErrorType, number>;
    ignorable: number;
  };
}

export interface DemoData {
  sales: SaleRow[];
  bank: BankRow[];
  truth: GroundTruth;
}

interface DraftSale {
  id: number;
  day: number;
  amountCents: number;
  channel: Channel;
  processor?: Processor;
  cardType?: CardType;
  installments?: number;
  /** Autorización POS (tarjeta) o boleta de la transferencia. */
  authNo?: string;
  customer?: Customer;
  reference: string;
  description: string;
}

interface DraftBank {
  id: number;
  day: number;
  amountCents: number;
  description: string;
  order: number;
  reference: string;
}

const PROCESSOR_LABEL: Record<Processor, string> = { VISANET: 'VisaNet', BAC: 'BAC Credomatic', NEONET: 'NeoNet' };
const BANK_PROCESSOR_LABEL: Record<Processor, string> = { VISANET: 'VISANET', BAC: 'BAC CREDOMATIC', NEONET: 'NEONET' };
const TRANSFER_PREFIXES = ['DEP TRF', 'TRF', 'TRANSF', 'CR TRANSFERENCIA', 'ACH'];
const NO_REF_TRANSFER = ['CREDITO POR TRANSFERENCIA', 'TRANSFERENCIA RECIBIDA', 'ACREDITAMIENTO ACH'];
const CASH_DEPOSITS = ['DEPOSITO EFECTIVO', 'DEP EFECTIVO VENTANILLA', 'DEPOSITO EN EFECTIVO'];
const BANK_CHARGES = [
  'CARGO MANEJO DE CUENTA',
  'COMISION POR CHEQUERA',
  'CARGO ESTADO DE CUENTA',
  'COMISION TRANSFERENCIA ACH',
  'IMPUESTO TIMBRES FISCALES',
];

const pad = (n: number, w: number) => String(n).padStart(w, '0');

function parsePeriod(period: string): { startDay: number; days: number } {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  const y = Number(m?.[1]);
  const mo = Number(m?.[2]);
  const startDay = m ? ymdToDay(y, mo, 1) : null;
  if (startDay === null) throw new Error(`Período inválido: ${period} (se espera YYYY-MM)`);
  const next = mo === 12 ? ymdToDay(y + 1, 1, 1) : ymdToDay(y, mo + 1, 1);
  if (next === null) throw new Error(`Período inválido: ${period}`);
  return { startDay, days: next - startDay };
}

/** Números únicos de `digits` dígitos (sin cero inicial). */
function uniqueNumbers(rng: Rng, digits: number) {
  const used = new Set<number>();
  const min = 10 ** (digits - 1);
  const max = 10 ** digits - 1;
  return (): string => {
    for (;;) {
      const n = rng.int(min, max);
      if (!used.has(n)) {
        used.add(n);
        return String(n);
      }
    }
  };
}

export function generateDemo(opts: GenerateOptions): DemoData {
  if (!Number.isSafeInteger(opts.sales) || opts.sales < 50) throw new Error('--sales debe ser un entero ≥ 50');
  if (!Number.isSafeInteger(opts.seed)) throw new Error('--seed debe ser un entero');
  const cfg: DemoConfig = DIFFICULTY_PRESETS[opts.difficulty];
  const rng = new Rng(opts.seed);
  const { startDay, days } = parsePeriod(opts.period);
  const lastDay = startDay + days - 1;
  const N = opts.sales;

  const customers = customerPool(rng, Math.min(600, Math.max(60, Math.round(N / 50))));
  const authNo = uniqueNumbers(rng, 6);
  const boletaNo = uniqueNumbers(rng, 9);

  // ── 1. Ventas ──────────────────────────────────────────────────────────────
  const roundCents = cfg.roundValues.map((q) => q * 100);
  const drafts: DraftSale[] = [];
  for (let id = 0; id < N; id++) {
    const day = startDay + rng.int(0, days - 1);
    const channel = rng.weighted<Channel>([
      ['cash', cfg.channelMix.cash],
      ['card', cfg.channelMix.card],
      ['transfer', cfg.channelMix.transfer],
    ]);
    let amountCents: number;
    if (rng.chance(cfg.roundPct)) amountCents = rng.pick(roundCents);
    else {
      const v = Math.round(cfg.amount.medianCents * Math.exp(cfg.amount.sigma * rng.normal()));
      amountCents = Math.min(cfg.amount.maxCents, Math.max(cfg.amount.minCents, v));
    }
    const s: DraftSale = { id, day, amountCents, channel, reference: '', description: '' };
    if (channel === 'card') {
      s.processor = rng.weighted<Processor>([
        ['VISANET', cfg.processorMix.VISANET],
        ['BAC', cfg.processorMix.BAC],
        ['NEONET', cfg.processorMix.NEONET],
      ]);
      const card = rng.weighted(cfg.cardMix);
      s.cardType = card.cardType;
      s.installments = card.installments;
      s.authNo = authNo();
    } else if (channel === 'transfer') {
      s.customer = rng.pick(customers);
      s.authNo = boletaNo();
    }
    drafts.push(s);
  }
  // Orden del archivo: por fecha (estable). La factura sigue ese orden.
  drafts.sort((a, b) => a.day - b.day || a.id - b.id);
  drafts.forEach((s, i) => {
    s.reference = `FAC-${5_000_001 + i}`;
    if (s.channel === 'cash') s.description = 'Efectivo';
    else if (s.channel === 'card') {
      const kind = s.cardType === 'debit' ? 'Débito' : 'Crédito';
      const cuotas = (s.installments ?? 1) > 1 ? ` ${s.installments} cuotas` : '';
      s.description = `Tarjeta ${PROCESSOR_LABEL[s.processor ?? 'VISANET']} ${kind}${cuotas} Aut. ${s.authNo}`;
    } else s.description = `Transferencia ${s.customer?.name ?? ''} Boleta ${s.authNo}`;
  });

  // ── 2. Roles: qué ventas llevan error o pago parcial ───────────────────────
  const order = rng.shuffle(drafts.map((_, i) => i));
  const taken = new Set<number>();
  const takeRole = (count: number, eligible: (s: DraftSale) => boolean): DraftSale[] => {
    const out: DraftSale[] = [];
    for (const i of order) {
      if (out.length >= count) break;
      const s = drafts[i];
      if (!s || taken.has(i) || !eligible(s)) continue;
      taken.add(i);
      out.push(s);
    }
    return out;
  };
  const errCount = (t: SeededErrorType) => Math.round(N * cfg.errors[t]);
  const isTransfer = (s: DraftSale) => s.channel === 'transfer';
  // Una venta con tarjeta liquidada en lote diario no puede quedar "sin cobro" de forma
  // identificable: el banco solo muestra el total del lote y saber qué venta faltó exige el
  // detalle de liquidación del procesador (F3: el motor la vería como lote incompleto).
  const batchSettled = (s: DraftSale) =>
    s.channel === 'card' && findProcessor(DEMO_COMMISSIONS, s.processor)?.settlement.mode === 'daily_batch';
  // Tampoco se siembra donde el error sería indistinguible por construcción: otra venta del
  // mismo día, canal y monto (transferencia o efectivo) hace intercambiable a la faltante.
  const sameKey = new Map<string, number>();
  const dupKey = (s: DraftSale) => `${s.channel}|${s.day}|${s.amountCents}`;
  for (const s of drafts) if (s.channel !== 'card') sameKey.set(dupKey(s), (sameKey.get(dupKey(s)) ?? 0) + 1);
  // Efectivo: si dos ventanas distintas (≤5 ventas consecutivas del día) suman lo mismo y una
  // contiene a la venta, quitarla deja otra ventana con la suma del depósito (indistinguible).
  const cashDays = new Map<number, DraftSale[]>();
  for (const s of drafts) if (s.channel === 'cash') cashDays.set(s.day, [...(cashDays.get(s.day) ?? []), s]);
  const collidingCash = new Set<number>();
  for (const list of cashDays.values()) {
    const bySum = new Map<number, { from: number; to: number }[]>();
    for (let a = 0; a < list.length; a++) {
      let sum = 0;
      for (let b = a; b < Math.min(list.length, a + 5); b++) {
        sum += list[b]?.amountCents ?? 0;
        const arr = bySum.get(sum) ?? [];
        arr.push({ from: a, to: b });
        bySum.set(sum, arr);
      }
    }
    for (const arr of bySum.values()) {
      if (arr.length < 2) continue;
      for (const w of arr) for (let k = w.from; k <= w.to; k++) collidingCash.add(list[k]?.id ?? -1);
    }
  }
  const distinguishable = (s: DraftSale) =>
    s.channel === 'card' || ((sameKey.get(dupKey(s)) ?? 0) === 1 && !collidingCash.has(s.id));
  const unpaid = takeRole(
    errCount('venta_sin_cobro'),
    (s) => s.day <= lastDay - cfg.lagMax && !batchSettled(s) && distinguishable(s),
  );
  const altered = takeRole(errCount('monto_alterado'), (s) => isTransfer(s) || s.processor === 'BAC');
  const late = takeRole(errCount('fecha_fuera_de_rango'), isTransfer);
  const partial = takeRole(Math.round(N * cfg.partialPct), (s) => isTransfer(s) && s.amountCents >= 3_000);

  // ── 3. Banco derivado ──────────────────────────────────────────────────────
  const bank: DraftBank[] = [];
  const addBank = (day: number, amountCents: number, description: string): number => {
    const id = bank.length;
    bank.push({ id, day, amountCents, description, order: rng.next(), reference: '' });
    return id;
  };
  type GroupDraft = Omit<TruthGroup, 'bank' | 'sales' | 'id'> & { bank: number[]; sales: number[] };
  const groups: GroupDraft[] = [];
  type ErrorDraft = Omit<TruthError, 'bank' | 'sales' | 'of'> & { bank: number[]; sales: number[]; of?: number };
  const errors: ErrorDraft[] = [];
  const ignorable: number[] = [];

  const n = cfg.noise;
  const transferText = (s: { customer?: Customer; authNo?: string }, forceRef: boolean): string => {
    if (!forceRef && rng.chance(n.noRefPct)) return rng.pick(NO_REF_TRANSFER);
    const c = s.customer ?? rng.pick(customers);
    let name = bankText(c.name);
    if (rng.chance(n.abbrevPct)) name = abbreviate(name, c.kind);
    if (rng.chance(n.typoPct)) name = typo(rng, name);
    const num = rng.chance(0.5) ? pad(Number(s.authNo), 11) : (s.authNo ?? '');
    let text = `${rng.pick(TRANSFER_PREFIXES)} ${num} ${name}`.replace(/[.,]/g, '');
    if (!forceRef && rng.chance(n.truncatePct)) text = text.slice(0, n.truncateTo).trimEnd();
    return text;
  };
  const cardTx = (s: DraftSale) => `POS ${BANK_PROCESSOR_LABEL[s.processor ?? 'BAC']} AUT ${s.authNo}`;
  const lag = ([a, b]: readonly [number, number]) => rng.int(a, b);
  const netOf = (s: DraftSale) => {
    const proc = findProcessor(DEMO_COMMISSIONS, s.processor);
    if (!proc) throw new Error(`Procesador sin configuración demo: ${s.processor}`);
    return expectedNet(s.amountCents, proc, findFee(proc, s.cardType, s.installments)).net;
  };
  const procSettings = (p: Processor) => {
    const proc = findProcessor(DEMO_COMMISSIONS, p);
    if (!proc) throw new Error(`Procesador sin configuración demo: ${p}`);
    return proc;
  };

  const special = new Set<DraftSale>([...unpaid, ...altered, ...late, ...partial]);
  const cashByDay = new Map<number, DraftSale[]>();
  const batches = new Map<string, DraftSale[]>();
  for (const s of drafts) {
    if (special.has(s)) continue;
    if (s.channel === 'transfer') {
      const b = addBank(s.day + lag(cfg.lag.transfer), s.amountCents, transferText(s, false));
      groups.push({ kind: '1:1', channel: 'transfer', bank: [b], sales: [s.id] });
    } else if (s.channel === 'card') {
      const proc = procSettings(s.processor ?? 'VISANET');
      if (proc.settlement.mode === 'per_transaction') {
        const net = netOf(s);
        const b = addBank(s.day + rng.int(proc.settlement.daysMin, proc.settlement.daysMax), net, cardTx(s));
        groups.push({ kind: '1:1', channel: 'card', processor: s.processor, bank: [b], sales: [s.id], feeCents: s.amountCents - net });
      } else {
        const key = `${s.processor}|${s.day}`;
        const list = batches.get(key) ?? [];
        list.push(s);
        batches.set(key, list);
      }
    } else {
      const list = cashByDay.get(s.day) ?? [];
      list.push(s);
      cashByDay.set(s.day, list);
    }
  }

  // Lotes diarios netos por procesador (P3b).
  const lote: Record<string, number> = { VISANET: 1000, NEONET: 5000, BAC: 8000 };
  for (const list of batches.values()) {
    const first = list[0];
    if (!first?.processor) continue;
    const proc = procSettings(first.processor);
    const gross = list.reduce((t, s) => t + s.amountCents, 0);
    const net = list.reduce((t, s) => t + netOf(s), 0);
    lote[first.processor] = (lote[first.processor] ?? 0) + 1;
    const day = first.day + rng.int(proc.settlement.daysMin, proc.settlement.daysMax);
    const b = addBank(day, net, `LIQ ${BANK_PROCESSOR_LABEL[first.processor]} LOTE ${lote[first.processor]}`);
    groups.push({ kind: 'batch', channel: 'card', processor: first.processor, bank: [b], sales: list.map((s) => s.id), feeCents: gross - net });
  }

  // Efectivo: depósitos que agrupan 2–5 ventas del mismo día (1:N); una sola venta → 1:1.
  for (const list of cashByDay.values()) {
    let i = 0;
    while (i < list.length) {
      const remaining = list.length - i;
      const size = remaining <= 5 ? remaining : rng.int(2, Math.min(5, remaining - 2));
      const chunk = list.slice(i, i + size);
      i += size;
      const total = chunk.reduce((t, s) => t + s.amountCents, 0);
      const first = chunk[0];
      if (!first) continue;
      const ag = rng.chance(0.5) ? ` AG ${pad(rng.int(1, 99), 3)}` : '';
      const b = addBank(first.day + lag(cfg.lag.cash), total, `${rng.pick(CASH_DEPOSITS)}${ag}`);
      groups.push({ kind: chunk.length === 1 ? '1:1' : '1:N', channel: 'cash', bank: [b], sales: chunk.map((s) => s.id) });
    }
  }

  // N:1: la venta se paga en 2–3 abonos parciales (cada uno con su propia transferencia).
  for (const s of partial) {
    const parts = rng.int(2, 3);
    const cuts: number[] = [];
    while (cuts.length < parts - 1) {
      const c = rng.int(100, s.amountCents - 100);
      if (cuts.every((o) => Math.abs(o - c) >= 100)) cuts.push(c); // cada abono ≥ Q1
    }
    cuts.sort((a, b) => a - b);
    const bounds = [0, ...cuts, s.amountCents];
    const ids: number[] = [];
    for (let k = 0; k < parts; k++) {
      const amount = (bounds[k + 1] ?? 0) - (bounds[k] ?? 0);
      const text = transferText({ customer: s.customer, authNo: boletaNo() }, false);
      ids.push(addBank(s.day + lag(cfg.lag.partial), amount, text));
    }
    groups.push({ kind: 'N:1', channel: 'transfer', bank: ids, sales: [s.id] });
  }

  // ── 4. Errores sembrados ───────────────────────────────────────────────────
  for (const s of unpaid) errors.push({ type: 'venta_sin_cobro', bank: [], sales: [s.id] });
  for (const s of altered) {
    const expected = s.channel === 'card' ? netOf(s) : s.amountCents;
    let delta = rng.int(500, 50_000) * (rng.chance(0.5) ? 1 : -1);
    if (expected + delta <= 0) delta = -delta;
    const text = s.channel === 'card' ? cardTx(s) : transferText(s, true);
    const b = addBank(s.day + lag(cfg.lag.transfer), expected + delta, text);
    errors.push({ type: 'monto_alterado', bank: [b], sales: [s.id], deltaCents: delta });
  }
  for (const s of late) {
    const lagDays = lag(cfg.lag.late);
    const b = addBank(s.day + lagDays, s.amountCents, transferText(s, true));
    errors.push({ type: 'fecha_fuera_de_rango', bank: [b], sales: [s.id], lagDays });
  }
  for (let k = 0; k < errCount('pago_no_reportado'); k++) {
    const v = Math.round(cfg.amount.medianCents * Math.exp(cfg.amount.sigma * rng.normal()));
    const amount = Math.min(cfg.amount.maxCents, Math.max(cfg.amount.minCents, v));
    const b = addBank(startDay + rng.int(0, days - 1), amount, transferText({ authNo: boletaNo() }, true));
    errors.push({ type: 'pago_no_reportado', bank: [b], sales: [] });
  }
  // Cargos bancarios sueltos: débitos que el motor debe ignorar (no son pagos).
  const charges = Math.max(5, Math.round(N * cfg.bankChargesPerSale));
  for (let k = 0; k < charges; k++) {
    ignorable.push(addBank(startDay + rng.int(0, days - 1), -rng.int(1_500, 15_000), rng.pick(BANK_CHARGES)));
  }

  // ── 5. Orden de archivo, documento bancario y duplicados ───────────────────
  const bankSorted = [...bank].sort((a, b) => a.day - b.day || a.order - b.order);
  bankSorted.forEach((b, i) => {
    b.reference = String(70_000_001 + i); // número de documento del banco: único por fila
  });
  const salesSorted = [...drafts];

  // Duplicados: copias exactas de filas ya conciliadas (banco 1:1 de transferencia o cualquier venta en grupo).
  const bankDupCandidates = groups.filter((g) => g.kind === '1:1' && g.channel === 'transfer').map((g) => g.bank[0] ?? -1);
  const saleDupCandidates = groups.flatMap((g) => g.sales);
  rng.shuffle(bankDupCandidates);
  rng.shuffle(saleDupCandidates);
  const bankDupOf = new Map<number, number>(); // original → copia
  const saleDupOf = new Map<number, number>();
  let nextSaleId = N;
  for (let k = 0; k < errCount('duplicado'); k++) {
    const useBank = rng.chance(0.5) && bankDupCandidates.length > 0;
    if (useBank) {
      const orig = bankDupCandidates.pop();
      const src = orig === undefined ? undefined : bank[orig];
      if (!src) continue;
      const copy: DraftBank = { ...src, id: bank.length };
      bank.push(copy);
      bankDupOf.set(src.id, copy.id);
      errors.push({ type: 'duplicado', bank: [copy.id], sales: [], of: src.id });
    } else {
      const orig = saleDupCandidates.pop();
      const src = orig === undefined ? undefined : drafts.find((d) => d.id === orig);
      if (!src) continue;
      const copy: DraftSale = { ...src, id: nextSaleId++ };
      drafts.push(copy);
      saleDupOf.set(src.id, copy.id);
      errors.push({ type: 'duplicado', bank: [], sales: [copy.id], of: src.id });
    }
  }

  // Numeración final (la copia va justo debajo del original) y rowKeys.
  const bankKey = new Map<number, string>();
  const bankRows: BankRow[] = [];
  const pushBank = (b: DraftBank) => {
    const rowNo = bankRows.length + 2;
    bankKey.set(b.id, rowKey('bank', rowNo));
    bankRows.push({ rowNo, day: b.day, description: b.description, reference: b.reference, amountCents: b.amountCents });
  };
  for (const b of bankSorted) {
    pushBank(b);
    const c = bankDupOf.get(b.id);
    const copy = c === undefined ? undefined : bank[c];
    if (copy) pushBank(copy);
  }
  const saleKey = new Map<number, string>();
  const saleRows: SaleRow[] = [];
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const pushSale = (s: DraftSale) => {
    const rowNo = saleRows.length + 2;
    saleKey.set(s.id, rowKey('sales', rowNo));
    saleRows.push({ rowNo, day: s.day, reference: s.reference, description: s.description, amountCents: s.amountCents, currency: 'GTQ' });
  };
  for (const s of salesSorted) {
    pushSale(s);
    const c = saleDupOf.get(s.id);
    const copy = c === undefined ? undefined : byId.get(c);
    if (copy) pushSale(copy);
  }

  const bk = (id: number) => bankKey.get(id) ?? `bank:?${id}`;
  const sk = (id: number) => saleKey.get(id) ?? `sales:?${id}`;

  // Grupos 1:1 indistinguibles por monto y día (03 §8.2).
  const saleById = new Map(drafts.map((d) => [d.id, d]));
  const oneToOne = new Map<string, number>();
  const keyOf = (g: GroupDraft) => {
    const s = saleById.get(g.sales[0] ?? -1);
    return `${g.channel}|${s?.day}|${s?.amountCents}`;
  };
  for (const g of groups) if (g.kind === '1:1') oneToOne.set(keyOf(g), (oneToOne.get(keyOf(g)) ?? 0) + 1);

  const truthGroups: TruthGroup[] = groups.map((g, i) => {
    const out: TruthGroup = { id: `g${i + 1}`, kind: g.kind, channel: g.channel, bank: g.bank.map(bk), sales: g.sales.map(sk) };
    if (g.processor) out.processor = g.processor;
    if (g.feeCents !== undefined) out.feeCents = g.feeCents;
    if (g.kind === '1:1' && (oneToOne.get(keyOf(g)) ?? 0) > 1) out.interchangeable = true;
    return out;
  });
  const truthErrors: TruthError[] = errors.map((e) => {
    const out: TruthError = { type: e.type, bank: e.bank.map(bk), sales: e.sales.map(sk) };
    if (e.deltaCents !== undefined) out.deltaCents = e.deltaCents;
    if (e.lagDays !== undefined) out.lagDays = e.lagDays;
    if (e.of !== undefined) out.of = e.bank.length > 0 ? bk(e.of) : sk(e.of);
    return out;
  });

  const groupsByKind: Record<GroupKind, number> = { '1:1': 0, '1:N': 0, 'N:1': 0, batch: 0 };
  for (const g of truthGroups) groupsByKind[g.kind]++;
  const errorsByType: Record<SeededErrorType, number> = {
    pago_no_reportado: 0,
    venta_sin_cobro: 0,
    monto_alterado: 0,
    fecha_fuera_de_rango: 0,
    duplicado: 0,
  };
  for (const e of truthErrors) errorsByType[e.type]++;

  return {
    sales: saleRows,
    bank: bankRows,
    truth: {
      generator: GENERATOR_VERSION,
      seed: opts.seed,
      difficulty: opts.difficulty,
      period: opts.period,
      files: { bank: BANK_FILE, sales: SALES_FILE },
      rowKeyFormat: '<bank|sales>:r<fila física 1-based; la fila 1 es el encabezado>',
      commissions: DEMO_COMMISSIONS,
      groups: truthGroups,
      errors: truthErrors,
      ignorable: ignorable.map(bk),
      stats: {
        salesRows: saleRows.length,
        bankRows: bankRows.length,
        groupsByKind,
        errorsByType,
        ignorable: ignorable.length,
      },
    },
  };
}
