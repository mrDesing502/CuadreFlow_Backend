import { headerFingerprint } from '../../lib/normalize/text.js';
import { createTemplateBody, type TemplateInput } from './templates.schemas.js';
import { templatesRepo } from './templates.repo.js';

/**
 * Plantillas de sistema (businessId null). Son GENÉRICAS y provisionales: los formatos reales de
 * los bancos de GT están pendientes con el cliente (00-decisiones). El generador demo (F2)
 * produce archivos con estos encabezados.
 */
const BANK_DC_HEADERS = ['Fecha', 'Descripción', 'Referencia', 'Débito', 'Crédito'];
const BANK_SIGNED_HEADERS = ['Fecha', 'Descripción', 'Referencia', 'Monto'];
const SALES_HEADERS = ['Fecha', 'Referencia', 'Descripción', 'Monto', 'Moneda'];

const gt = { dateFormat: 'dd/MM/yyyy', decimalSep: '.', thousandsSep: ',' } as const;

export const SYSTEM_TEMPLATES: TemplateInput[] = [
  {
    name: 'Banco genérico CSV — débito/crédito',
    source: 'bank',
    fileType: 'csv',
    headerRow: 0,
    headers: BANK_DC_HEADERS,
    columns: { date: 'Fecha', description: 'Descripción', reference: 'Referencia', debit: 'Débito', credit: 'Crédito' },
    parse: { ...gt, signMode: 'debitCredit' },
    defaultCurrency: 'GTQ',
  },
  {
    name: 'Banco genérico CSV — monto con signo',
    source: 'bank',
    fileType: 'csv',
    headerRow: 0,
    headers: BANK_SIGNED_HEADERS,
    columns: { date: 'Fecha', description: 'Descripción', reference: 'Referencia', amount: 'Monto' },
    parse: { ...gt, signMode: 'signed' },
    defaultCurrency: 'GTQ',
  },
  {
    name: 'Banco genérico XLSX — débito/crédito',
    source: 'bank',
    fileType: 'xlsx',
    headerRow: 0,
    headers: BANK_DC_HEADERS,
    columns: { date: 'Fecha', description: 'Descripción', reference: 'Referencia', debit: 'Débito', credit: 'Crédito' },
    parse: { ...gt, signMode: 'debitCredit' },
    defaultCurrency: 'GTQ',
  },
  {
    name: 'Ventas genérico CSV',
    source: 'sales',
    fileType: 'csv',
    headerRow: 0,
    headers: SALES_HEADERS,
    columns: { date: 'Fecha', reference: 'Referencia', description: 'Descripción', amount: 'Monto', currency: 'Moneda' },
    parse: { ...gt, signMode: 'signed' },
    defaultCurrency: 'GTQ',
  },
  {
    name: 'Ventas genérico XLSX',
    source: 'sales',
    fileType: 'xlsx',
    headerRow: 0,
    headers: SALES_HEADERS,
    columns: { date: 'Fecha', reference: 'Referencia', description: 'Descripción', amount: 'Monto', currency: 'Moneda' },
    parse: { ...gt, signMode: 'signed' },
    defaultCurrency: 'GTQ',
  },
];

/** Idempotente (upsert por nombre). Se ejecuta al arrancar el API y con `npm run db:seed`. */
export async function seedSystemTemplates(): Promise<number> {
  for (const t of SYSTEM_TEMPLATES) {
    const { headers, ...def } = createTemplateBody.parse(t);
    await templatesRepo.upsertSystem(def.name, { ...def, headerFingerprint: headerFingerprint(headers ?? []) });
  }
  return SYSTEM_TEMPLATES.length;
}
