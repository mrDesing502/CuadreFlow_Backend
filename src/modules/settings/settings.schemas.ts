import { z } from 'zod';
import { CARD_TYPES } from '../../lib/fees/commissions.js';

/**
 * Validación de los parámetros del motor (03 §6.1 y `EngineSettings`). La usa el worker `match`
 * sobre el `settingsSnapshot` de la corrida (nada sin validar llega al motor) y F4 al editar
 * `settings`. Rangos conservadores: un valor absurdo no puede disparar el costo del motor.
 */
const rate = z.number().min(0).max(1);
const cents = z.number().int().min(0).max(1_000_000_000);
const days = z.number().int().min(0).max(31);

const feeRule = z.object({ cardType: z.enum(CARD_TYPES), installments: z.number().int().min(1).max(48), pct: rate, fixedCents: cents }).strict();

const processorSchema = z
  .object({
    code: z.string().regex(/^[A-Z0-9_]{2,20}$/),
    aliases: z.array(z.string().max(40)).max(20),
    settlement: z.object({ mode: z.enum(['daily_batch', 'per_transaction']), daysMin: days, daysMax: days }).strict(),
    fees: z.array(feeRule).max(40),
    defaultFee: z.object({ pct: rate, fixedCents: cents }).strict(),
    vatOnFee: z.object({ enabled: z.boolean(), rate }).strict(),
    withholdings: z
      .array(z.object({ name: z.string().max(60), base: z.enum(['gross', 'sale_vat']), rate, enabled: z.boolean() }).strict())
      .max(10),
    rounding: z.literal('per_transaction'),
  })
  .strict();

export const engineSettingsSchema = z
  .object({
    weights: z.object({ amount: z.number().min(0).max(100), date: z.number().min(0).max(100), reference: z.number().min(0).max(100), commission: z.number().min(0).max(100) }).strict(),
    thresholds: z.object({ auto: z.number().min(0).max(100), suggested: z.number().min(0).max(100), ambiguityGap: z.number().min(0).max(50) }).strict(),
    tolerance: z.object({ absCents: cents, pct: rate, capCents: cents, perItemCents: z.number().int().min(0).max(100) }).strict(),
    window: z
      .object({
        lagMin: z.number().int().min(-7).max(0),
        lagMaxDays: days,
        fuzzyExtraDays: days,
        strongNumDays: z.number().int().min(0).max(62),
        strongNumMinDigits: z.number().int().min(4).max(20),
        holidays: z.array(z.number().int().min(0).max(100_000)).max(400),
      })
      .strict(),
    fuzzy: z
      .object({
        commonTokenRatio: rate,
        commonTokenMinCount: z.number().int().min(0).max(1_000_000),
        rareTokenMaxDf: z.number().int().min(1).max(10_000),
        minTextSimilarity: rate,
        affinity: rate,
        contradiction: rate,
        genericTokens: z.array(z.string().max(40)).max(200),
      })
      .strict(),
    subsetSum: z
      .object({
        maxItems: z.number().int().min(2).max(6),
        maxCandidates: z.number().int().min(2).max(60),
        daysBefore: days,
        daysAfter: days,
        nodeBudget: z.number().int().min(1).max(1_000_000),
        globalNodeBudget: z.number().int().min(1).max(200_000_000),
        wallClockMs: z.number().int().min(100).max(60_000),
      })
      .strict(),
    cashRuns: z.object({ enabled: z.boolean(), maxGap: z.number().int().min(0).max(1) }).strict(),
    severity: z.object({ mediumFromCents: cents, highFromCents: cents, criticalFromCents: cents }).strict(),
    nonBankChannels: z.array(z.string().max(20)).max(10),
    commissions: z
      .object({
        processors: z.array(processorSchema).max(20),
        feeInferenceRange: z.object({ minPct: rate, maxPct: rate }).strict(),
      })
      .strict(),
  })
  .strict();

/** Lo que guarda `settings.matching` (F4 lo edita): cada bloque es opcional y parcial. */
const sh = engineSettingsSchema.shape;
export const engineOverridesSchema = z
  .object({
    weights: sh.weights.partial().optional(),
    thresholds: sh.thresholds.partial().optional(),
    tolerance: sh.tolerance.partial().optional(),
    window: sh.window.partial().optional(),
    fuzzy: sh.fuzzy.partial().optional(),
    subsetSum: sh.subsetSum.partial().optional(),
    cashRuns: sh.cashRuns.partial().optional(),
    severity: sh.severity.partial().optional(),
    nonBankChannels: sh.nonBankChannels.optional(),
    commissions: sh.commissions.partial().optional(),
  })
  .strict();

const retentionSchema = z.object({ months: z.number().int().min(1).max(120) }).strict();

/** Coherencia entre campos del motor (los rangos individuales ya los valida `engineSettingsSchema`). */
const matchingBody = engineSettingsSchema.superRefine((m, ctx) => {
  const bad = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  if (m.thresholds.suggested > m.thresholds.auto) bad(['thresholds', 'suggested'], 'suggested debe ser <= auto');
  const s = m.severity;
  if (s.mediumFromCents > s.highFromCents) bad(['severity', 'mediumFromCents'], 'mediumFromCents debe ser <= highFromCents');
  if (s.highFromCents > s.criticalFromCents) bad(['severity', 'highFromCents'], 'highFromCents debe ser <= criticalFromCents');
  const f = m.commissions.feeInferenceRange;
  if (f.minPct > f.maxPct) bad(['commissions', 'feeInferenceRange', 'minPct'], 'minPct debe ser <= maxPct');
  if (m.window.lagMin > 0 || m.window.lagMaxDays < 0) bad(['window'], 'lagMin debe ser <= 0 <= lagMaxDays');
});

export const updateSettingsBody = z
  .object({ matching: matchingBody, retention: retentionSchema, version: z.number().int().min(1) })
  .strict();
export type UpdateSettingsBody = z.infer<typeof updateSettingsBody>;
