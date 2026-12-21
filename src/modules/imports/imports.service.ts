import { createReadStream } from 'node:fs';
import { Types } from 'mongoose';
import { toBuffer } from '../../lib/db/mongo.js';
import type { Queue } from 'bullmq';
import { DataError } from '../../lib/files/errors.js';
import { sniffFile } from '../../lib/files/sniff.js';
import { prescanXlsx } from '../../lib/files/zipScan.js';
import type { UploadedFile } from '../../lib/files/storage.js';
import { declaredFileType } from '../../lib/files/upload.js';
import { AppError, Errors } from '../../lib/http/errors.js';
import { dayToIso, suggestDateOrder } from '../../lib/normalize/dates.js';
import { headerFingerprint, sanitizeFileName } from '../../lib/normalize/text.js';
import { jobIds } from '../../lib/queue/queues.js';
import type { Storage } from '../../lib/storage/index.js';
import { resolveColumns } from '../../workers/normalize/parsers/applyTemplate.js';
import { cellToText, DEFAULT_LIMITS, isEmptyRow, type Cell, type ParserLimits } from '../../workers/normalize/parsers/types.js';
import { openRows } from '../../workers/normalize/rows.js';
import { periodsRepo } from '../periods/periods.repo.js';
import type { TemplateDoc } from '../templates/templates.model.js';
import { templatesRepo } from '../templates/templates.repo.js';
import { toSnapshot } from '../templates/templates.service.js';
import type { ImportDoc } from './imports.model.js';
import { importsRepo } from './imports.repo.js';
import type { CreateImportBody, PreviewQuery } from './imports.schemas.js';
import { createGate, type Gate } from './previewGate.js';

export interface ImportsDeps {
  normalizeQueue?: Pick<Queue, 'add'>;
  uploads: Storage;
  /** Cupo de vistas previas (una a la vez por proceso); se puede inyectar en tests. */
  previewGate?: Gate;
}

export interface Actor {
  userId: string;
  businessId: string;
}

/** Lo que el servicio necesita de un archivo recibido: de multer o descargado de una subida directa. */
export type IncomingFile = Pick<UploadedFile, 'path' | 'filename' | 'originalname' | 'size' | 'sha256' | 'mimetype'>;

type ImportTarget = Pick<CreateImportBody, 'source' | 'templateId' | 'periodId' | 'periodKey'>;

/** Plantilla visible para el negocio y del mismo origen; si se da `fileType`, también del mismo tipo. */
export async function resolveTemplate(actor: Actor, body: ImportTarget, fileType?: 'csv' | 'xlsx'): Promise<TemplateDoc> {
  const tpl = await templatesRepo.findVisibleById(actor.businessId, body.templateId);
  if (!tpl) throw Errors.notFound('Plantilla no encontrada');
  if (tpl.source !== body.source) {
    throw Errors.validation([{ path: 'templateId', message: 'La plantilla es de otro origen' }]);
  }
  if (fileType !== undefined && fileType !== tpl.fileType) {
    throw Errors.templateMismatch([{ path: 'templateId', message: `La plantilla es para archivos ${tpl.fileType}` }]);
  }
  return tpl;
}

/** Período del negocio por ID (404 si no es suyo) o por clave (se crea abierto); debe estar abierto. */
export async function resolveOpenPeriod(actor: Actor, body: ImportTarget) {
  const period = body.periodId
    ? await periodsRepo.findById(actor.businessId, body.periodId)
    : await periodsRepo.ensureByKey(actor.businessId, body.periodKey ?? '');
  if (!period) throw Errors.notFound('Período no encontrado');
  if (period.status !== 'open') throw Errors.periodClosed();
  return period;
}

const PREVIEW_ROWS = 20;
const PREVIEW_SCAN_ROWS = 80;
const PREVIEW_WAIT_MS = 3_000;
/**
 * Tope de descompresión solo de la vista previa (el worker conserva los 150 MB). Medido con la
 * demo de 50 000 filas (sharedStrings de ~5 MB, hoja de ~10 MB; la vista previa solo lee la cabeza
 * de la hoja): sobra margen y acota el heap del API.
 */
const PREVIEW_MAX_UNCOMPRESSED = 40 * 1024 * 1024;
const PREVIEW_LIMITS: ParserLimits = { ...DEFAULT_LIMITS, maxUncompressedBytes: PREVIEW_MAX_UNCOMPRESSED };

/** Error de datos del archivo → HTTP. */
function toHttp(err: unknown): never {
  if (err instanceof DataError) {
    if (err.code === 'TEMPLATE_MISMATCH') throw Errors.templateMismatch([{ message: err.message }]);
    throw Errors.unsupportedFile(err.message);
  }
  throw err;
}

/** Magic bytes + pre-scan de zip: la extensión declarada debe coincidir con el contenido. */
async function inspectUpload(file: IncomingFile): Promise<'csv' | 'xlsx'> {
  const declared = declaredFileType(file.originalname);
  if (!declared) throw Errors.unsupportedFile();
  try {
    const s = await sniffFile(file.path, declared);
    if (s.type === 'xlsx') await prescanXlsx(file.path);
    return s.type;
  } catch (err) {
    return toHttp(err);
  }
}

const previewCell = (c: Cell | undefined): string =>
  c !== undefined && typeof c === 'object' ? dayToIso(Math.floor(c.serial) - 25569) : cellToText(c);

export function toPublicImport(i: ImportDoc) {
  return {
    id: i._id.toString(),
    periodId: i.periodId.toString(),
    kind: i.kind,
    source: i.source,
    templateId: i.templateId?.toString() ?? null,
    fileName: i.fileName ?? null,
    fileType: i.fileType ?? null,
    sizeBytes: i.sizeBytes ?? null,
    status: i.status,
    jobId: i.jobId ?? null,
    stats: i.stats,
    errors: (i.errorsSample ?? []).map((e) => ({ row: e.row, code: e.code, message: e.message })),
    dateRange: i.dateRange ?? null,
    currencies: i.currencies ?? [],
    failedReason: i.failedReason ?? null,
    durationMs: i.durationMs ?? null,
    createdAt: i.createdAt,
    finishedAt: i.finishedAt ?? null,
  };
}

export function createImportsService(deps: ImportsDeps) {
  const previewGate = deps.previewGate ?? createGate({ waitMs: PREVIEW_WAIT_MS });
  return {
    /** POST /imports: valida, registra el import (índice único = archivo duplicado) y encola. */
    async create(actor: Actor, file: IncomingFile, body: CreateImportBody, requestId?: string) {
      const queue = deps.normalizeQueue;
      if (!queue) throw Errors.serviceUnavailable();
      const tpl = await resolveTemplate(actor, body);
      const type = await inspectUpload(file);
      if (type !== tpl.fileType) {
        throw Errors.templateMismatch([{ path: 'templateId', message: `La plantilla es para archivos ${tpl.fileType}` }]);
      }
      const period = await resolveOpenPeriod(actor, body);

      const businessId = new Types.ObjectId(actor.businessId);
      const fileHash = Buffer.from(file.sha256, 'hex').subarray(0, 16);
      const importId = new Types.ObjectId();
      const jobId = jobIds.normalize({ importId: importId.toString() });
      // En el almacén antes de encolar: el worker lo lee de ahí.
      await deps.uploads.put(file.filename, createReadStream(file.path), { contentType: file.mimetype });
      try {
        await importsRepo.create({
          _id: importId,
          businessId,
          periodId: period._id,
          kind: 'file',
          source: body.source,
          templateId: tpl._id,
          templateSnapshot: toSnapshot(tpl),
          fileName: sanitizeFileName(file.originalname),
          fileType: type,
          storedName: file.filename,
          fileHash,
          sizeBytes: file.size,
          status: 'queued',
          jobId,
          createdBy: new Types.ObjectId(actor.userId),
        } as Partial<ImportDoc>);
      } catch (err) {
        await deps.uploads.delete(file.filename).catch(() => undefined);
        if ((err as { code?: number }).code === 11000) {
          const existing = await importsRepo.findActiveByHash(businessId, fileHash);
          throw Errors.duplicateFile(existing?._id.toString() ?? '');
        }
        throw err;
      }
      try {
        await queue.add('normalize', { importId: importId.toString(), ...(requestId ? { requestId } : {}) }, { jobId });
      } catch {
        await deps.uploads.delete(file.filename).catch(() => undefined);
        // Sin Redis no hay job: el import queda `failed` (libera el índice de duplicados).
        await importsRepo.markFailed(importId, 'No se pudo encolar el procesamiento');
        throw Errors.serviceUnavailable();
      }
      return { importId: importId.toString(), jobId };
    },

    /**
     * POST /imports/preview: encabezados, 20 filas de muestra, plantilla detectada y problemas de
     * mapeo. Lee solo las primeras filas por stream; el archivo se borra siempre (controller).
     */
    async preview(actor: Actor, file: IncomingFile, q: PreviewQuery) {
      const type = await inspectUpload(file);
      let candidates: TemplateDoc[];
      if (q.templateId) {
        const t = await templatesRepo.findVisibleById(actor.businessId, q.templateId);
        if (!t) throw Errors.notFound('Plantilla no encontrada');
        if (t.fileType !== type) {
          throw Errors.templateMismatch([{ path: 'templateId', message: `La plantilla es para archivos ${t.fileType}` }]);
        }
        candidates = [t];
      } else {
        candidates = await templatesRepo.listVisible(actor.businessId, { fileType: type });
      }

      const rows: Cell[][] = [];
      const release = await previewGate.acquire();
      try {
        const only = q.templateId && candidates[0] ? toSnapshot(candidates[0]) : undefined;
        const it = await openRows(
          file.path,
          {
            fileType: type,
            sheet: only?.sheet ?? null,
            parse: only?.parse ?? { dateFormat: 'dd/MM/yyyy', decimalSep: '.', thousandsSep: ',', signMode: 'signed' },
          },
          PREVIEW_LIMITS,
        );
        for await (const r of it) {
          if (isEmptyRow(r.cells)) continue;
          rows.push(r.cells);
          if (rows.length >= PREVIEW_SCAN_ROWS) break;
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
        if (err instanceof DataError && err.code === 'ZIP_LIMIT') {
          throw new AppError(
            413,
            'FILE_TOO_LARGE',
            'El archivo es demasiado grande al descomprimirlo (máximo 40 MB). Divídelo en archivos más pequeños.',
          );
        }
        return toHttp(err);
      } finally {
        release();
      }

      // Autodetección: huella de los encabezados en la fila que indica cada plantilla.
      let chosen: TemplateDoc | undefined = q.templateId ? candidates[0] : undefined;
      if (!chosen) {
        chosen = candidates.find((t) => {
          const header = rows[t.headerRow];
          if (!t.headerFingerprint || !header) return false;
          const fp = toBuffer(t.headerFingerprint);
          return fp !== null && headerFingerprint(header.map(cellToText)).equals(fp);
        });
      }
      const headerIdx = chosen?.headerRow ?? 0;
      const header = rows[headerIdx] ?? [];
      const sample = rows.slice(headerIdx + 1, headerIdx + 1 + PREVIEW_ROWS);
      const issues = chosen ? resolveColumns(toSnapshot(chosen), header).issues : [];
      const dateCol = chosen ? resolveColumns(toSnapshot(chosen), header).columns.date : undefined;
      const dateSamples = dateCol === undefined ? [] : rows.slice(headerIdx + 1).map((r) => cellToText(r[dateCol]));
      return {
        fileType: type,
        headers: header.map(cellToText),
        sampleRows: sample.map((r) => r.map(previewCell)),
        detectedTemplateId: q.templateId ? null : (chosen?._id.toString() ?? null),
        templateId: chosen?._id.toString() ?? null,
        mappingIssues: issues,
        suggestedDateFormat: suggestDateOrder(dateSamples),
      };
    },

    async get(actor: Actor, id: string) {
      const imp = await importsRepo.findById(actor.businessId, id);
      if (!imp) throw Errors.notFound('Import no encontrado');
      return toPublicImport(imp);
    },
  };
}

export type ImportsService = ReturnType<typeof createImportsService>;
