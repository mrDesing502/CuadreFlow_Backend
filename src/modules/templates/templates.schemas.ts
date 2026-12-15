import { z } from 'zod';
import { DATE_FORMATS } from '../../lib/normalize/dates.js';
import { CURRENCIES } from '../../lib/normalize/money.js';
import { FILE_TYPES, SIGN_MODES, SOURCES } from './templates.model.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Nombre de columna: letras (con tildes), números y puntuación común de bancos. Sin `$` ni
 * claves especiales (04: prototype pollution / operadores Mongo).
 */
const columnName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N} ._()#/°-]+$/u, 'Nombre de columna no permitido')
  .refine((v) => !FORBIDDEN_KEYS.has(v), 'Nombre de columna no permitido');
const columnRef = z.union([z.number().int().min(0).max(49), columnName]);

const columns = z
  .object({
    date: columnRef,
    amount: columnRef.optional(),
    debit: columnRef.optional(),
    credit: columnRef.optional(),
    type: columnRef.optional(),
    reference: columnRef.optional(),
    description: columnRef.optional(),
    currency: columnRef.optional(),
    counterparty: columnRef.optional(),
  })
  .strict();

const parse = z
  .object({
    dateFormat: z.enum(DATE_FORMATS),
    decimalSep: z.enum(['.', ',']),
    thousandsSep: z.enum([',', '.', ' ', '']),
    signMode: z.enum(SIGN_MODES),
    delimiter: z.enum([',', ';', '\t', '|']).optional(),
    encoding: z.enum(['utf8', 'latin1']).optional(),
  })
  .strict();

const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N} ._()#/&,—–-]+$/u, 'Nombre no permitido');

export const templateFields = z
  .object({
    name,
    source: z.enum(SOURCES),
    bankCode: z.string().regex(/^[A-Z0-9_]{1,20}$/).optional(),
    fileType: z.enum(FILE_TYPES),
    sheet: z.union([z.string().trim().min(1).max(31), z.number().int().min(0).max(49)]).optional(),
    headerRow: z.number().int().min(0).max(50),
    columns,
    parse,
    defaultCurrency: z.enum(CURRENCIES).default('GTQ'),
    /** Encabezados reales del archivo (de la vista previa) para calcular la huella de autodetección. */
    headers: z.array(z.string().max(128)).max(50).optional(),
  })
  .strict();

export type TemplateInput = z.infer<typeof templateFields>;

/** Reglas cruzadas: columnas según el modo de signo y opciones según el tipo de archivo. */
export function checkTemplateRules(t: TemplateInput, ctx: z.RefinementCtx) {
  const need =
    t.parse.signMode === 'debitCredit'
      ? (['debit', 'credit'] as const)
      : t.parse.signMode === 'typeColumn'
        ? (['amount', 'type'] as const)
        : (['amount'] as const);
  for (const k of need) {
    if (t.columns[k] === undefined) {
      ctx.addIssue({ code: 'custom', path: ['columns', k], message: `Obligatoria con signMode=${t.parse.signMode}` });
    }
  }
  if (t.parse.decimalSep === t.parse.thousandsSep) {
    ctx.addIssue({ code: 'custom', path: ['parse', 'thousandsSep'], message: 'Debe ser distinto del separador decimal' });
  }
  if (t.fileType === 'csv' && t.sheet !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['sheet'], message: 'Solo aplica a xlsx' });
  }
  if (t.fileType === 'xlsx' && (t.parse.delimiter !== undefined || t.parse.encoding !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['parse'], message: 'delimiter y encoding solo aplican a csv' });
  }
}

export const createTemplateBody = templateFields.superRefine(checkTemplateRules);

export const updateTemplateBody = templateFields
  .partial()
  .extend({ version: z.number().int().min(1) })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'Nada que actualizar');
export type UpdateTemplateBody = z.infer<typeof updateTemplateBody>;

export const listTemplatesQuery = z
  .object({ source: z.enum(SOURCES).optional(), fileType: z.enum(FILE_TYPES).optional() })
  .strict();
export type ListTemplatesQuery = z.infer<typeof listTemplatesQuery>;
