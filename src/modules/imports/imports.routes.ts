import { Router, type RequestHandler } from 'express';
import { validate } from '../../lib/http/validate.js';
import { idParams } from '../../lib/http/schemas.js';
import { removeUploadOnError } from '../../lib/files/upload.js';
import type { createImportsController } from './imports.controller.js';
import { createImportBody, previewQuery } from './imports.schemas.js';

type Controller = ReturnType<typeof createImportsController>;

/**
 * Se monta detrás de requireAuth. Orden: rate limit de subidas → multer (UUID + límites) →
 * zod de los campos → controller. Cualquier error borra el archivo crudo.
 */
export function importsRoutes(ctrl: Controller, uploadLimiter: RequestHandler, upload: RequestHandler): Router {
  const r = Router();
  r.post('/preview', uploadLimiter, validate({ query: previewQuery }), upload, ctrl.preview);
  r.post('/', uploadLimiter, upload, validate({ body: createImportBody }), ctrl.create);
  r.get('/:id', validate({ params: idParams }), ctrl.get);
  r.use(removeUploadOnError);
  return r;
}
