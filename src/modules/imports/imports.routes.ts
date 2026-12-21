import { Router, type RequestHandler } from 'express';
import { validate } from '../../lib/http/validate.js';
import { idParams } from '../../lib/http/schemas.js';
import { removeUploadOnError } from '../../lib/files/upload.js';
import { requireRole } from '../auth/auth.middleware.js';
import type { createImportsController } from './imports.controller.js';
import type { createDirectImportsController } from './imports.direct.js';
import { createImportBody, directTokenBody, previewQuery, registerDirectBody } from './imports.schemas.js';

type Controller = ReturnType<typeof createImportsController>;

export interface DirectRoutes {
  ctrl: ReturnType<typeof createDirectImportsController>;
  /** Cupo propio para registrar; el permiso consume el mismo cupo que la subida multipart. */
  registerLimiter: RequestHandler;
}

/**
 * Se monta detrás de requireAuth. Orden: rate limit de subidas → multer (UUID + límites) →
 * zod de los campos → controller. Cualquier error borra el archivo crudo.
 * Subida directa (Blob): solo `owner`; con almacenamiento en disco responde 409.
 */
export function importsRoutes(
  ctrl: Controller,
  uploadLimiter: RequestHandler,
  upload: RequestHandler,
  direct: DirectRoutes,
): Router {
  const r = Router();
  r.post('/preview', uploadLimiter, validate({ query: previewQuery }), upload, ctrl.preview);
  r.post('/direct/token', requireRole('owner'), direct.ctrl.enabled, uploadLimiter, validate({ body: directTokenBody }), direct.ctrl.token);
  r.post('/direct', requireRole('owner'), direct.ctrl.enabled, direct.registerLimiter, validate({ body: registerDirectBody }), direct.ctrl.register);
  r.post('/', uploadLimiter, upload, validate({ body: createImportBody }), ctrl.create);
  r.get('/:id', validate({ params: idParams }), ctrl.get);
  r.use(removeUploadOnError);
  return r;
}
