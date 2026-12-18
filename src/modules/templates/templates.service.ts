import mongoose, { Types } from 'mongoose';
import { AppError, Errors } from '../../lib/http/errors.js';
import { headerFingerprint } from '../../lib/normalize/text.js';
import { ImportModel } from '../imports/imports.model.js';
import type { TemplateSnapshot } from '../../workers/normalize/parsers/applyTemplate.js';
import { templatesRepo } from './templates.repo.js';
import type { TemplateDoc } from './templates.model.js';
import { createTemplateBody, type ListTemplatesQuery, type TemplateInput, type UpdateTemplateBody } from './templates.schemas.js';

const isDupKey = (err: unknown) => (err as { code?: number }).code === 11000;

export function toPublicTemplate(t: TemplateDoc) {
  return {
    id: t._id.toString(),
    scope: t.scope,
    name: t.name,
    source: t.source,
    bankCode: t.bankCode ?? null,
    fileType: t.fileType,
    sheet: (t.sheet as string | number | undefined) ?? null,
    headerRow: t.headerRow,
    hasFingerprint: Boolean(t.headerFingerprint),
    columns: t.columns,
    parse: t.parse,
    defaultCurrency: t.defaultCurrency,
    version: t.version,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

/** Copia inmutable que se guarda en el import (reproducibilidad, 02 §1.4). */
export function toSnapshot(t: TemplateDoc): TemplateSnapshot {
  const p = t.parse as TemplateSnapshot['parse'];
  return {
    source: t.source,
    fileType: t.fileType,
    sheet: (t.sheet as string | number | undefined) ?? null,
    headerRow: t.headerRow,
    columns: { ...t.columns },
    parse: {
      dateFormat: p.dateFormat,
      decimalSep: p.decimalSep,
      thousandsSep: p.thousandsSep,
      signMode: p.signMode,
      delimiter: p.delimiter ?? null,
      encoding: p.encoding ?? null,
    },
    defaultCurrency: t.defaultCurrency,
  };
}

function toDocFields(input: TemplateInput) {
  const { headers, ...rest } = input;
  return { ...rest, ...(headers ? { headerFingerprint: headerFingerprint(headers) } : {}) };
}

/** Documento → entrada editable (para fusionar un PATCH y revalidar las reglas cruzadas). */
function toInput(t: TemplateDoc): TemplateInput {
  const pub = toPublicTemplate(t);
  const parse = Object.fromEntries(Object.entries(pub.parse).filter(([, v]) => v !== undefined && v !== null));
  const columns = Object.fromEntries(Object.entries(pub.columns).filter(([, v]) => v !== undefined && v !== null));
  return {
    name: pub.name,
    source: pub.source,
    fileType: pub.fileType,
    headerRow: pub.headerRow,
    defaultCurrency: pub.defaultCurrency,
    ...(pub.bankCode ? { bankCode: pub.bankCode } : {}),
    ...(pub.sheet !== null ? { sheet: pub.sheet } : {}),
    columns: columns as TemplateInput['columns'],
    parse: parse as TemplateInput['parse'],
  };
}

export const templatesService = {
  async list(businessId: string, q: ListTemplatesQuery) {
    return (await templatesRepo.listVisible(businessId, q)).map(toPublicTemplate);
  },

  async get(businessId: string, id: string) {
    const t = await templatesRepo.findVisibleById(businessId, id);
    if (!t) throw Errors.notFound('Plantilla no encontrada');
    return t;
  },

  async create(businessId: string, input: TemplateInput) {
    try {
      const t = await templatesRepo.create({
        ...toDocFields(input),
        businessId: new Types.ObjectId(businessId),
        scope: 'business',
        version: 1,
      } as Partial<TemplateDoc>);
      return toPublicTemplate(t);
    } catch (err) {
      if (isDupKey(err)) throw Errors.conflict('Ya existe una plantilla con ese nombre');
      throw err;
    }
  },

  async update(businessId: string, id: string, patch: UpdateTemplateBody) {
    const current = await templatesRepo.findVisibleById(businessId, id);
    if (!current) throw Errors.notFound('Plantilla no encontrada');
    if (current.scope === 'system') throw Errors.conflict('Las plantillas del sistema son de solo lectura');
    const { version, ...changes } = patch;
    const merged = createTemplateBody.parse({ ...toInput(current), ...changes });
    const fields = toDocFields(merged);
    const unset = (['bankCode', 'sheet'] as const).filter((k) => fields[k] === undefined);
    const parse = Object.fromEntries(Object.entries(fields.parse).filter(([, v]) => v !== undefined));
    const columns = Object.fromEntries(Object.entries(fields.columns).filter(([, v]) => v !== undefined));
    try {
      const updated = await templatesRepo.updateVersioned(
        businessId,
        id,
        version,
        { ...fields, parse, columns },
        unset,
      );
      if (!updated) throw Errors.conflict('La plantilla cambió mientras la editabas; recárgala', [{ path: 'version', message: 'desactualizada' }]);
      return toPublicTemplate(updated);
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (isDupKey(err)) throw Errors.conflict('Ya existe una plantilla con ese nombre');
      throw err;
    }
  },

  async remove(businessId: string, id: string) {
    const current = await templatesRepo.findVisibleById(businessId, id);
    if (!current) throw Errors.notFound('Plantilla no encontrada');
    if (current.scope === 'system') throw Errors.conflict('Las plantillas del sistema no se pueden borrar');
    // Los imports guardan una copia (templateSnapshot): solo bloquea si hay uno en curso.
    const inUse = await ImportModel.exists({
      businessId: new Types.ObjectId(businessId),
      templateId: current._id,
      status: mongoose.trusted({ $in: ['queued', 'processing'] }),
    }).exec();
    if (inUse) throw Errors.conflict('La plantilla está en uso por un import en curso');
    if (!(await templatesRepo.deleteOwned(businessId, id))) throw Errors.notFound('Plantilla no encontrada');
  },
};
