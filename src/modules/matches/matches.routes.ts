import { Router, type Request, type RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { idParams } from '../../lib/http/schemas.js';
import { validate } from '../../lib/http/validate.js';
import { matchesReviewService } from './matches.review.service.js';
import { patchMatchBody, type PatchMatchBody } from './matches.schemas.js';
import { matchesService } from './matches.service.js';

const biz = (req: Request) => {
  if (!req.auth) throw Errors.unauthorized();
  return req.auth.businessId;
};

/** Se monta detrás de requireAuth. Lectura: cualquier rol. */
export function matchesRoutes(): Router {
  const r = Router();
  const get: RequestHandler = async (req, res) => {
    res.json({ data: await matchesService.get(biz(req), String(req.params.id)) });
  };
  const patch: RequestHandler = async (req, res) => {
    if (!req.auth) throw Errors.unauthorized();
    const actor = { userId: req.auth.userId, businessId: req.auth.businessId, requestId: String(req.id) };
    res.json({ data: await matchesReviewService.patch(actor, String(req.params.id), req.body as PatchMatchBody) });
  };
  r.patch('/:id', validate({ params: idParams, body: patchMatchBody }), patch);
  r.get('/:id', validate({ params: idParams }), get);
  return r;
}
