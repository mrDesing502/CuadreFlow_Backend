import { Router, type Request, type RequestHandler } from 'express';
import { pipeline } from 'node:stream/promises';
import { Errors } from '../../lib/http/errors.js';
import { idParams } from '../../lib/http/schemas.js';
import { validate } from '../../lib/http/validate.js';
import { createExportBody, type CreateExportBody } from './exports.schemas.js';
import type { ExportsService } from './exports.service.js';

const auth = (req: Request) => {
  if (!req.auth) throw Errors.unauthorized();
  return req.auth;
};

/** `POST /reconciliations/:id/exports`: se monta en `/reconciliations` detrás de requireAuth (cualquier rol). */
export function reconciliationExportsRoutes(service: ExportsService, exportLimiter: RequestHandler): Router {
  const r = Router();
  const create: RequestHandler = async (req, res) => {
    const a = auth(req);
    const out = await service.create(
      { userId: a.userId, businessId: a.businessId, requestId: String(req.id) },
      String(req.params.id),
      req.body as CreateExportBody,
    );
    res.status(202).location(`/api/v1/jobs/${out.jobId}`).json({ data: out });
  };
  r.post('/:id/exports', exportLimiter, validate({ params: idParams, body: createExportBody }), create);
  return r;
}

/** `/exports`: detrás de requireAuth, cualquier rol. */
export function exportsRoutes(service: ExportsService): Router {
  const r = Router();
  r.get('/:id', validate({ params: idParams }), async (req, res) => {
    res.json({ data: await service.get(auth(req).businessId, String(req.params.id)) });
  });
  r.get('/:id/download', validate({ params: idParams }), async (req, res) => {
    const d = await service.openDownload(auth(req).businessId, String(req.params.id));
    res.setHeader('Cache-Control', 'no-store');
    if ('url' in d) {
      // Sin `res.redirect`: no hace falta repetir el enlace firmado en el cuerpo.
      res.status(302).setHeader('Location', d.url).end();
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', d.contentType);
    res.setHeader('Content-Length', String(d.size));
    res.setHeader('Content-Disposition', `attachment; filename="${d.filename}"`);
    await pipeline(d.stream, res);
  });
  return r;
}
