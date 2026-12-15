import { Router, type RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { validate } from '../../lib/http/validate.js';
import { jobParams } from './jobs.schemas.js';
import type { JobsService } from './jobs.service.js';

/** Se monta detrás de requireAuth. */
export function jobsRoutes(service: JobsService): Router {
  const r = Router();
  const get: RequestHandler = async (req, res) => {
    if (!req.auth) throw Errors.unauthorized();
    res.json({ data: await service.get(req.auth.businessId, String(req.params.id)) });
  };
  r.get('/:id', validate({ params: jobParams }), get);
  return r;
}
