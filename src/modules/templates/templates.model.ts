import { Schema, model, type InferSchemaType, type Types } from 'mongoose';
import { DATE_FORMATS } from '../../lib/normalize/dates.js';
import { CURRENCIES } from '../../lib/normalize/money.js';

export const SOURCES = ['bank', 'sales'] as const;
export type Source = (typeof SOURCES)[number];
export const FILE_TYPES = ['csv', 'xlsx'] as const;
export type FileType = (typeof FILE_TYPES)[number];
export const SIGN_MODES = ['signed', 'debitCredit', 'typeColumn'] as const;
export const COLUMN_KEYS = [
  'date',
  'amount',
  'debit',
  'credit',
  'type',
  'reference',
  'description',
  'currency',
  'counterparty',
] as const;
export type ColumnKey = (typeof COLUMN_KEYS)[number];
/** Nombre de encabezado o índice (0-based) de columna. */
export type ColumnRef = string | number;

const columnsSchema = new Schema(
  Object.fromEntries(COLUMN_KEYS.map((k) => [k, { type: Schema.Types.Mixed }])),
  { _id: false },
);

const parseSchema = new Schema(
  {
    dateFormat: { type: String, enum: DATE_FORMATS, required: true },
    decimalSep: { type: String, enum: ['.', ','], required: true },
    thousandsSep: { type: String, enum: [',', '.', ' ', ''], required: true },
    signMode: { type: String, enum: SIGN_MODES, required: true },
    /** Solo CSV. Sin valor = autodetectar entre , ; TAB y |. */
    delimiter: { type: String, enum: [',', ';', '\t', '|'] },
    /** Solo CSV. Sin valor = autodetectar (UTF-8 válido o Latin-1). */
    encoding: { type: String, enum: ['utf8', 'latin1'] },
  },
  { _id: false },
);

/** 02 §1.2. businessId null = plantilla de sistema (semilla), visible para todos y de solo lectura. */
const templateSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, default: null },
    scope: { type: String, enum: ['system', 'business'], required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    source: { type: String, enum: SOURCES, required: true },
    bankCode: { type: String, maxlength: 20 },
    fileType: { type: String, enum: FILE_TYPES, required: true },
    /** Solo xlsx: nombre o índice (0-based) de hoja; sin valor = primera hoja. */
    sheet: { type: Schema.Types.Mixed },
    /** Filas basura antes del encabezado (0 = la primera fila es el encabezado). */
    headerRow: { type: Number, required: true, min: 0, max: 50 },
    headerFingerprint: { type: Buffer },
    columns: { type: columnsSchema, required: true },
    parse: { type: parseSchema, required: true },
    defaultCurrency: { type: String, enum: CURRENCIES, required: true, default: 'GTQ' },
    version: { type: Number, required: true, default: 1 },
  },
  { timestamps: true, collection: 'templates' },
);

templateSchema.index({ businessId: 1, name: 1 }, { unique: true });
templateSchema.index({ businessId: 1, source: 1, headerFingerprint: 1 });

export type TemplateDoc = InferSchemaType<typeof templateSchema> & {
  _id: Types.ObjectId;
  columns: Partial<Record<ColumnKey, ColumnRef>>;
};
export const TemplateModel = model('Template', templateSchema);
