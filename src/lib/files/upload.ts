import { extname } from 'node:path';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import multer from 'multer';
import { AppError, Errors } from '../http/errors.js';
import { hashingDiskStorage, removeFileQuietly } from './storage.js';

export const EXTENSIONS = new Set(['.csv', '.xlsx']);
/** El MIME lo declara el cliente (no es confiable): filtro grueso; la verdad son los magic bytes. */
export const MIME_TYPES = new Set([
  'text/csv',
  'text/plain',
  'application/csv',
  'application/vnd.ms-excel',
  'application/octet-stream',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

export function declaredFileType(originalName: string): 'csv' | 'xlsx' | null {
  const ext = extname(originalName).toLowerCase();
  return ext === '.csv' ? 'csv' : ext === '.xlsx' ? 'xlsx' : null;
}

/**
 * multer ≥2.0.2 (04, requisito 11) con nombre UUID, un solo archivo y límites estrictos
 * (04: files 1, fields 10). Traduce los errores de multer al formato común.
 */
export function singleFileUpload(opts: { dir: string; maxMb: number; field?: string }): RequestHandler {
  const mw = multer({
    storage: hashingDiskStorage(opts.dir),
    limits: {
      fileSize: opts.maxMb * 1024 * 1024,
      files: 1,
      fields: 10,
      fieldSize: 1024,
      fieldNameSize: 100,
      parts: 12,
      headerPairs: 100,
    },
    fileFilter: (_req, file, cb) => {
      if (!EXTENSIONS.has(extname(file.originalname).toLowerCase()) || !MIME_TYPES.has(file.mimetype)) {
        cb(Errors.unsupportedFile());
        return;
      }
      cb(null, true);
    },
  }).single(opts.field ?? 'file');

  return (req, res, next) => {
    mw(req, res, (err: unknown) => {
      if (err instanceof AppError) return next(err);
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') return next(Errors.fileTooLarge(opts.maxMb));
        return next(Errors.validation([{ path: err.field ?? 'file', message: err.code }], 'Subida no válida'));
      }
      if (err) return next(Errors.validation([], 'Subida no válida'));
      if (!req.file) return next(Errors.validation([{ path: 'file', message: 'Falta el archivo' }]));
      next();
    });
  };
}

/** Si algo falla después de multer, el archivo crudo se borra (01 §2.4). */
export const removeUploadOnError: ErrorRequestHandler = (err, req, _res, next) => {
  void removeFileQuietly(req.file?.path)
    .catch(() => undefined)
    .finally(() => next(err));
};
