import { describe, expect, it } from 'vitest';
import { expectedNet, findFee, type CommissionSettings } from '../../lib/fees/commissions.js';
import { ymdToDay } from '../../lib/normalize/dates.js';
import type { EngineTx } from '../types.js';
import { D, run, tx } from './helpers.js';

const COMMISSIONS: CommissionSettings = {
  processors: [
    {
      code: 'VISANET',
      aliases: ['VISANET'],
      settlement: { mode: 'daily_batch', daysMin: 1, daysMax: 3 },
      fees: [
        { cardType: 'debit', installments: 1, pct: 0.025, fixedCents: 0 },
        { cardType: 'credit', installments: 1, pct: 0.035, fixedCents: 0 },
      ],
      defaultFee: { pct: 0.035, fixedCents: 0 },
      vatOnFee: { enabled: true, rate: 0.12 },
      withholdings: [],
      rounding: 'per_transaction',
    },
    {
      code: 'BAC',
      aliases: ['BAC', 'CREDOMATIC'],
      settlement: { mode: 'per_transaction', daysMin: 1, daysMax: 2 },
      fees: [
        { cardType: 'debit', installments: 1, pct: 0.022, fixedCents: 0 },
        { cardType: 'credit', installments: 1, pct: 0.032, fixedCents: 0 },
      ],
      defaultFee: { pct: 0.032, fixedCents: 0 },
      vatOnFee: { enabled: true, rate: 0.12 },
      withholdings: [],
      rounding: 'per_transaction',
    },
  ],
  feeInferenceRange: { minPct: 0.01, maxPct: 0.08 },
};
const visa = COMMISSIONS.processors[0];
const bac = COMMISSIONS.processors[1];
const net = (gross: number, p = bac, card: 'debit' | 'credit' = 'credit') => {
  if (!p) throw new Error('sin procesador');
  return expectedNet(gross, p, findFee(p, card, 1)).net;
};

/** Cada transacción aparece como mucho en un match (03 §2.5). */
function expectNoDoubleMatch(matches: { bankIds: string[]; salesIds: string[] }[]) {
  const seen = new Set<string>();
  for (const m of matches) {
    for (const id of [...m.bankIds, ...m.salesIds]) {
      expect(seen.has(id), id).toBe(false);
      seen.add(id);
    }
  }
}

describe('P0 — pre-filtros', () => {
  it('duplicado exacto: se excluye y alerta con la fila original; el cargo bancario no alerta', () => {
    const orig = tx('bank', D(3), 15_000, '70000001 TRF 123456789 DISTRIB SOL');
    const copy = tx('bank', D(3), 15_000, '70000001 TRF 123456789 DISTRIB SOL', { dupOf: orig.id });
    const charge = tx('bank', D(4), -3500, 'CARGO MANEJO DE CUENTA');
    const sale = tx('sales', D(3), 15_000, 'FAC-1 Transferencia Distribuidora El Sol Boleta 123456789');
    const r = run([orig, copy, charge], [sale]);
    expect(r.find(orig.id)?.status).toBe('auto');
    const dup = r.alerts.find((a) => a.type === 'duplicado');
    expect(dup?.txIds).toEqual([copy.id, orig.id]);
    expect(dup?.severity).toBe('medium');
    expect(r.alerts.some((a) => a.txIds.includes(charge.id))).toBe(false);
    expect(r.stats.ignoredCharges).toBe(1);
  });
});

describe('P1/P2 — exacta y tolerancia', () => {
  it('P1: monto idéntico con boleta compartida → automático, con breakdown', () => {
    const b = tx('bank', D(4), 25_000, '70000002 DEP TRF 987654321 COMERCIAL QUETZAL');
    const s = tx('sales', D(2), 25_000, 'FAC-2 Transferencia Comercial El Quetzal Boleta 987654321');
    const m = run([b], [s]).find(b.id);
    expect(m).toMatchObject({ pass: 'P1', status: 'auto', kind: '1:1', diffCents: 0 });
    expect(m?.breakdown.reference.s).toBe(1);
    expect(m?.breakdown.amount.points).toBe(45);
    expect(m?.score).toBeGreaterThanOrEqual(85);
  });

  it('indistinguibles (mismo monto, día y canal, sin referencia): se emparejan en orden estable', () => {
    const b1 = tx('bank', D(3), 5000, 'TRANSFERENCIA RECIBIDA');
    const b2 = tx('bank', D(3), 5000, 'TRANSFERENCIA RECIBIDA');
    const s1 = tx('sales', D(3), 5000, 'Transferencia');
    const s2 = tx('sales', D(3), 5000, 'Transferencia');
    const r = run([b1, b2], [s1, s2]);
    expect(r.matches).toHaveLength(2);
    for (const m of r.matches) expect(m).toMatchObject({ status: 'auto', interchangeable: true });
    expectNoDoubleMatch(r.matches);
  });

  it('ambigüedad real (mismo monto, distinto día): queda sugerido con −10', () => {
    const b = tx('bank', D(4), 5000, 'TRANSFERENCIA RECIBIDA');
    const s1 = tx('sales', D(3), 5000, 'Transferencia');
    const s2 = tx('sales', D(4), 5000, 'Transferencia');
    const m = run([b], [s1, s2]).find(b.id);
    expect(m?.status).toBe('suggested');
    expect(m?.breakdown.adjustments.some((a) => a.points === -10)).toBe(true);
  });

  it('nombres que se contradicen no se emparejan aunque el monto sea igual', () => {
    const b = tx('bank', D(3), 30_000, 'TRF INVERSIONES ALTAMIRA');
    const s = tx('sales', D(3), 30_000, 'FAC-3 Transferencia Inversiones La Esperanza');
    const r = run([b], [s]);
    expect(r.matches).toHaveLength(0);
    expect(r.alerts.map((a) => a.type).sort()).toEqual(['pago_no_reportado', 'venta_sin_cobro']);
  });

  it('P2: diferencia dentro de tolerancia solo si la referencia confirma', () => {
    const b = tx('bank', D(3), 99_950, 'TRF 555666777 FERRETERIA SAN MIGUEL');
    const s = tx('sales', D(3), 100_000, 'FAC-4 Transferencia Ferretería San Miguel Boleta 555666777');
    const m = run([b], [s]).find(b.id);
    expect(m).toMatchObject({ pass: 'P2', diffCents: -50 });
    expect(m?.breakdown.amount.s).toBeLessThan(1);
    const b2 = tx('bank', D(3), 99_950, 'TRANSFERENCIA RECIBIDA');
    const s2 = tx('sales', D(3), 100_000, 'Transferencia');
    expect(run([b2], [s2]).matches).toHaveLength(0);
  });
});

describe('P3a/P3b — comisiones', () => {
  it('P3a: neto de BAC (tarifa por tipo de tarjeta + IVA) → automático', () => {
    const s = tx('sales', D(3), 18_000, 'FAC-5 Tarjeta BAC Crédito Aut. 654321');
    const b = tx('bank', D(4), net(18_000), '70000005 POS BAC CREDOMATIC AUT 654321');
    const m = run([b], [s], { commissions: COMMISSIONS }).find(b.id);
    expect(m).toMatchObject({ pass: 'P3a', status: 'auto', expectedCents: net(18_000), diffCents: 0 });
    expect(m?.breakdown.commission.s).toBe(1);
  });

  it('P3b: un abono por lote diario = Σ neto de las ventas del procesador y día', () => {
    const sales = [12_000, 8_550, 30_000].map((a, i) => tx('sales', D(3), a, `FAC-6${i} Tarjeta VisaNet Débito Aut. 11122${i}`));
    const total = sales.reduce((t, s) => t + net(s.amountCents, visa, 'debit'), 0);
    const b = tx('bank', D(5), total, '70000006 LIQ VISANET LOTE 1001');
    const r = run([b], sales, { commissions: COMMISSIONS });
    const m = r.find(b.id);
    expect(m).toMatchObject({ pass: 'P3b', status: 'auto', kind: '1:N' });
    expect(m?.salesIds).toHaveLength(3);
  });

  it('P3b: lote incompleto → sugerido sin la venta que falta, que alerta como venta sin cobro', () => {
    const paid = [12_345, 8_550, 30_000].map((a, i) => tx('sales', D(3), a, `FAC-7${i} Tarjeta VisaNet Crédito Aut. 22233${i}`));
    const unpaid = tx('sales', D(3), 4_321, 'FAC-79 Tarjeta VisaNet Crédito Aut. 222339');
    const total = paid.reduce((t, s) => t + net(s.amountCents, visa), 0);
    const b = tx('bank', D(5), total, '70000007 LIQ VISANET LOTE 1002');
    const r = run([b], [...paid, unpaid], { commissions: COMMISSIONS });
    expect(r.find(b.id)).toMatchObject({ pass: 'P3b', status: 'suggested' });
    expect(r.find(unpaid.id)).toBeUndefined();
    expect(r.alerts.find((a) => a.txIds.includes(unpaid.id))?.type).toBe('venta_sin_cobro');
  });
});

describe('P4 — fuzzy de referencia (nunca automático)', () => {
  it('monto alterado: boleta compartida, el monto no cuadra → sugerido + alerta con la diferencia', () => {
    const s = tx('sales', D(3), 20_000, 'FAC-8 Transferencia Librería Santa Ana Boleta 314159265');
    const b = tx('bank', D(4), 23_500, '70000008 TRF 314159265 LIB SANTA ANA');
    const r = run([b], [s]);
    expect(r.find(b.id)).toMatchObject({ pass: 'P4', status: 'suggested' });
    const a = r.alerts.find((x) => x.type === 'monto_alterado');
    expect(a).toMatchObject({ amountCents: 3500, severity: 'medium', txIds: [b.id, s.id] });
    expect(a?.matchKey).toBe(r.find(b.id)?.key);
  });

  it('fecha fuera de rango: boleta y monto correctos, 12 días después → sugerido + alerta', () => {
    const s = tx('sales', D(3), 45_000, 'FAC-9 Transferencia Panadería La Fe Boleta 271828182');
    const b = tx('bank', D(15), 45_000, '70000009 TRF 271828182 PANADERIA FE');
    const r = run([b], [s]);
    expect(r.find(b.id)).toMatchObject({ pass: 'P4', status: 'suggested' });
    expect(r.alerts.find((x) => x.type === 'fecha_fuera_de_rango')?.reason.params.lagDays).toBe(12);
  });

  it('un nombre parecido con otro monto y sin número no es match', () => {
    const s = tx('sales', D(3), 20_000, 'FAC-10 Transferencia Comercial San José');
    const b = tx('bank', D(3), 61_000, 'TRF COMERCIAL SAN JOSE');
    expect(run([b], [s]).matches).toHaveLength(0);
  });
});

describe('P5 — 1:N y N:1', () => {
  it('corte de caja: depósito = ventas en efectivo consecutivas del día → automático', () => {
    const cash = [4_550, 12_000, 7_325].map((a, i) => tx('sales', D(3), a, `FAC-2${i} Efectivo`));
    const other = tx('sales', D(3), 9_999, 'FAC-29 Efectivo');
    const b = tx('bank', D(4), 4_550 + 12_000 + 7_325, '70000010 DEPOSITO EFECTIVO');
    const r = run([b], [...cash, other]);
    const m = r.find(b.id);
    expect(m).toMatchObject({ pass: 'P5', kind: '1:N', status: 'auto' });
    expect(m?.salesIds).toEqual(cash.map((c) => c.id));
    expect(r.alerts.find((a) => a.txIds.includes(other.id))?.type).toBe('venta_sin_cobro');
  });

  it('corte de caja con una venta intermedia sin depositar (hueco)', () => {
    const a = tx('sales', D(3), 6_000, 'FAC-31 Efectivo');
    const gap = tx('sales', D(3), 2_500, 'FAC-32 Efectivo');
    const c = tx('sales', D(3), 3_100, 'FAC-33 Efectivo');
    const b = tx('bank', D(3), 9_100, '70000011 DEPOSITO EFECTIVO');
    const r = run([b], [a, gap, c]);
    expect(r.find(b.id)?.salesIds).toEqual([a.id, c.id]);
    expect(r.alerts.find((x) => x.txIds.includes(gap.id))?.type).toBe('venta_sin_cobro');
  });

  it('N:1: venta pagada en dos abonos con el nombre del cliente', () => {
    const s = tx('sales', D(3), 80_000, 'FAC-40 Transferencia Agropecuaria Del Valle Boleta 161803398');
    const b1 = tx('bank', D(3), 30_000, '70000012 TRF 111222333 AGROPECUARIA DEL VALLE');
    const b2 = tx('bank', D(5), 50_000, '70000013 TRF 444555666 AGROP DEL VALLE');
    const m = run([b1, b2], [s]).find(s.id);
    expect(m).toMatchObject({ pass: 'P5', kind: 'N:1', status: 'auto' });
    expect(m?.bankIds.sort()).toEqual([b1.id, b2.id].sort());
  });

  it('presupuesto: con nodeBudget mínimo no explora y deja alertas, sin romper nada', () => {
    const s = tx('sales', D(3), 80_000, 'FAC-41 Transferencia Agropecuaria Del Valle Boleta 161803399');
    const bs = [30_000, 20_000, 15_000, 10_000, 5_000].map((a, i) => tx('bank', D(4), a, `7000002${i} TRF 9990000${i}0 AGROPECUARIA DEL VALLE`));
    const r = run(bs, [s], { subsetSum: { nodeBudget: 1 } });
    expect(r.find(s.id)).toBeUndefined();
    expect(r.alerts.filter((a) => a.type === 'pago_no_reportado')).toHaveLength(5);
  });
});

describe('alertas de lo que queda libre (03 §7)', () => {
  it('severidad por monto y pendiente de acreditación al cierre', () => {
    const big = tx('bank', D(10), 3_000_000, 'TRF 123123123 CORPORACION ROBLE');
    const late = tx('sales', D(30), 9_000, 'FAC-50 Tarjeta BAC Débito Aut. 999111');
    const r = run([big], [late], { commissions: COMMISSIONS });
    const a = r.alerts.find((x) => x.txIds.includes(big.id));
    expect(a).toMatchObject({ type: 'pago_no_reportado', severity: 'critical', severityRank: 4 });
    expect(r.alerts.find((x) => x.txIds.includes(late.id))?.type).toBe('pendiente_acreditacion');
  });
});

describe('propiedades globales', () => {
  const dataset = (): { bank: EngineTx[]; sales: EngineTx[] } => {
    const bank: EngineTx[] = [];
    const sales: EngineTx[] = [];
    for (let i = 0; i < 40; i++) {
      const day = D(2 + (i % 20));
      const amt = 5_000 + ((i * 7919) % 90_000);
      sales.push(tx('sales', day, amt, `FAC-9${i} Transferencia Cliente${i} Boleta ${700000000 + i}`));
      if (i % 5 !== 0) bank.push(tx('bank', day + (i % 3), amt, `TRF ${700000000 + i} CLIENTE${i}`));
      sales.push(tx('sales', day, 5000, `FAC-8${i} Efectivo`));
    }
    return { bank, sales };
  };

  it('determinista: el orden de entrada no cambia el resultado', () => {
    const { bank, sales } = dataset();
    const a = run(bank, sales).matches.map((m) => `${m.key}:${m.status}:${m.score}`);
    const b = run([...bank].reverse(), [...sales].reverse()).matches.map((m) => `${m.key}:${m.status}:${m.score}`);
    expect(b.sort()).toEqual(a.sort());
  });

  it('elección mutua: ninguna transacción en dos matches', () => {
    const { bank, sales } = dataset();
    expectNoDoubleMatch(run(bank, sales).matches);
  });

  it('hereda decisiones: confirmado → manual; rechazado → no se vuelve a proponer', () => {
    const b = tx('bank', D(4), 25_000, 'TRF 222333444 COMERCIAL QUETZAL');
    const s = tx('sales', D(4), 25_000, 'FAC-60 Transferencia Comercial El Quetzal Boleta 222333444');
    const b2 = tx('bank', D(5), 7_000, 'TRF OTRO');
    const s2 = tx('sales', D(9), 9_000, 'FAC-61 Transferencia Otro');
    const rejected = run([b], [s], {}, { decisions: [{ matchId: 'm1', status: 'rejected', bankIds: [b.id], salesIds: [s.id] }] });
    expect(rejected.find(b.id)).toBeUndefined();
    const confirmed = run([b, b2], [s, s2], {}, { decisions: [{ matchId: 'm2', status: 'confirmed', bankIds: [b2.id], salesIds: [s2.id] }] });
    expect(confirmed.find(b2.id)).toMatchObject({ pass: 'manual', status: 'confirmed', inheritedFrom: 'm2' });
    expect(confirmed.find(b.id)?.status).toBe('auto');
  });

  it('alias aprendido: firma del banco ↔ firma de ventas cuenta como referencia fuerte', () => {
    const b = tx('bank', D(4), 40_000, 'TRF GRUPO K');
    const s = tx('sales', D(4), 40_123, 'FAC-70 Transferencia Alimentos Kompletos');
    expect(run([b], [s]).matches).toHaveLength(0);
    const r = run([b], [s], {}, { aliases: [{ bankSig: b.refSig, salesSig: s.refSig }] });
    expect(r.find(b.id)?.breakdown.reference.s).toBe(0.95);
  });
});

describe('transacciones arrastradas (F4 4.2c)', () => {
  it('un abono arrastrado del mes anterior sin pareja alerta pago_no_reportado con carried y no cuenta fuera de período', () => {
    const prev = ymdToDay(2026, 10, 29) ?? 0;
    const carried = tx('bank', prev, 50_000, 'DEP 777111', { carried: true });
    const stray = tx('bank', prev, 40_000, 'DEP 888222', { outOfPeriod: true });
    const r = run([carried, stray], []);
    expect(r.stats.outOfPeriodUnmatched).toBe(1);
    const a = r.alerts.filter((x) => x.type === 'pago_no_reportado');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ txIds: [carried.id], carried: true });
  });

  it('una venta arrastrada sin cobro alerta venta_sin_cobro con carried; una normal no lleva el flag', () => {
    const prev = ymdToDay(2026, 10, 20) ?? 0;
    const old = tx('sales', prev, 30_000, 'TRF 123456', { carried: true });
    const fresh = tx('sales', D(3), 20_000, 'TRF 654321');
    const r = run([], [old, fresh]);
    const byTx = new Map(r.alerts.map((x) => [x.txIds[0], x]));
    expect(byTx.get(old.id)).toMatchObject({ type: 'venta_sin_cobro', carried: true });
    expect(byTx.get(fresh.id)?.carried).toBeUndefined();
  });

  it('una venta arrastrada se empareja con el cobro del mes nuevo', () => {
    const sale = tx('sales', ymdToDay(2026, 10, 30) ?? 0, 12_345, 'TRF 424242', { carried: true });
    const bank = tx('bank', D(3), 12_345, 'TRF 424242');
    const r = run([bank], [sale]);
    expect(r.find(sale.id)).toBeDefined();
    expect(r.alerts).toHaveLength(0);
  });
});
