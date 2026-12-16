import { Router, type Request, type RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { idParams } from '../../lib/http/schemas.js';
import { validate } from '../../lib/http/validate.js';
import { createReconciliationBody, rerunBody, type CreateReconciliationBody } from './reconciliations.schemas.js';
import type { ReconciliationsService } from './reconciliations.service.js';

const actor = (req: Request) => {
  if (!req.auth) throw Errors.unauthorized();
  return { userId: req.auth.userId, businessId: req.auth.businessId };
};

/**
 * Se monta detrás de requireAuth (deny-by-default). Lanzar y consultar: cualquier rol (el
 * contador concilia). Las operaciones largas responden 202 con `Location: /api/v1/jobs/:jobId`.
 */
export function reconciliationsRoutes(service: ReconciliationsService): Router {
  const r = Router();
  const create: RequestHandler = async (req, res) => {
    const out = await service.create(actor(req), req.body as CreateReconciliationBody, String(req.id));
    res.status(202).location(`/api/v1/jobs/${out.jobId}`).json({ data: out });
  };
  const rerun: RequestHandler = async (req, res) => {
    const out = await service.rerun(actor(req), String(req.params.id), String(req.id));
    res.status(202).location(`/api/v1/jobs/${out.jobId}`).json({ data: out });
  };
  const get: RequestHandler = async (req, res) => {
    res.json({ data: await service.get(actor(req), String(req.params.id)) });
  };
  r.post('/', validate({ body: createReconciliationBody }), create);
  r.post('/:id/rerun', validate({ params: idParams, body: rerunBody }), rerun);
  r.get('/:id', validate({ params: idParams }), get);
  return r;
}
