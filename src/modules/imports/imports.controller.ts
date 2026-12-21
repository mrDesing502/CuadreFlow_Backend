import type { Request, RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { removeFileQuietly, type UploadedFile } from '../../lib/files/storage.js';
import type { ImportsService } from './imports.service.js';
import type { CreateImportBody, PreviewQuery } from './imports.schemas.js';

export const actor = (req: Request) => {
  if (!req.auth) throw Errors.unauthorized();
  return { userId: req.auth.userId, businessId: req.auth.businessId };
};

const uploaded = (req: Request): UploadedFile => {
  if (!req.file) throw Errors.validation([{ path: 'file', message: 'Falta el archivo' }]);
  return req.file as UploadedFile;
};

export function createImportsController(service: ImportsService) {
  const create: RequestHandler = async (req, res) => {
    const file = uploaded(req);
    try {
      const out = await service.create(actor(req), file, req.body as CreateImportBody, String(req.id));
      res.status(202).location(`/api/v1/jobs/${out.jobId}`).json({ data: out });
    } finally {
      // Ya quedó en el almacén (o se rechazó): el temporal sobra.
      await removeFileQuietly(file.path).catch(() => undefined);
    }
  };

  const preview: RequestHandler = async (req, res) => {
    const file = uploaded(req);
    try {
      res.json({ data: await service.preview(actor(req), file, req.query as PreviewQuery) });
    } finally {
      // La vista previa nunca conserva el archivo.
      await removeFileQuietly(file.path).catch(() => undefined);
    }
  };

  const get: RequestHandler = async (req, res) => {
    res.json({ data: await service.get(actor(req), String(req.params.id)) });
  };

  return { create, preview, get };
}
