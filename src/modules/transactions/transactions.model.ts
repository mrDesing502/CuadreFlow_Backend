import { Schema, model, type InferSchemaType, type Types } from 'mongoose';
import { SOURCES } from '../templates/templates.model.js';
import { CURRENCIES } from '../../lib/normalize/money.js';
import { CHANNELS } from '../../lib/normalize/reference.js';

const safeInt = { validator: Number.isSafeInteger, message: 'debe ser un entero seguro' };

/**
 * 02 §1.5 + 03 §1 — filas normalizadas, inmutables tras la importación. Se insertan con
 * `insertMany(..., { lean: true })` (sin hidratar), así que el parser ya entrega los tipos finales.
 */
const transactionSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, required: true },
    periodId: { type: Schema.Types.ObjectId, required: true },
    importId: { type: Schema.Types.ObjectId, required: true },
    source: { type: String, enum: SOURCES, required: true },
    rowNo: { type: Number, required: true },
    /** Medianoche UTC del día local (02 P2). */
    date: { type: Date, required: true },
    /** Días desde 1970-01-01: clave de bucket del matcher. */
    day: { type: Number, required: true, validate: safeInt },
    /** Centavos con signo: + entra al comercio, − sale. */
    amountCents: { type: Number, required: true, validate: safeInt },
    currency: { type: String, enum: CURRENCIES, required: true },
    refRaw: { type: String, maxlength: 120 },
    refText: { type: String, maxlength: 120 },
    refNums: { type: [String], default: undefined },
    refSig: { type: String, maxlength: 120 },
    description: { type: String, maxlength: 200 },
    counterparty: { type: String, maxlength: 120 },
    channel: { type: String, enum: CHANNELS },
    processor: { type: String, maxlength: 20 },
    contentHash: { type: Buffer, required: true },
    rowHash: { type: Buffer, required: true },
    dup: {
      type: new Schema({ inFile: Boolean, ofTxId: Schema.Types.ObjectId }, { _id: false }),
    },
    outOfPeriod: { type: Boolean },
    carriedFromTxId: { type: Schema.Types.ObjectId },
  },
  { timestamps: true, collection: 'transactions' },
);

// 02 §2.1: 4 índices + _id, deliberadamente pocos.
transactionSchema.index({ importId: 1, rowHash: 1 }, { unique: true });
transactionSchema.index({ importId: 1, day: 1 });
transactionSchema.index({ businessId: 1, source: 1, contentHash: 1 });
transactionSchema.index({ businessId: 1, periodId: 1 });

export type TransactionDoc = InferSchemaType<typeof transactionSchema> & { _id: Types.ObjectId };
export const TransactionModel = model('Transaction', transactionSchema);
