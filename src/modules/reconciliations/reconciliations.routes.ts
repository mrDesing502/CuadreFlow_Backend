import { Router, type Request, type RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { idParams } from '../../lib/http/schemas.js';
import { validate } from '../../lib/http/validate.js';
import { createReconciliationBody, rerunBody, type CreateReconciliationBody } from './reconciliations.schemas.js';
import { listMatchesQuery, manualMatchBody, type ListMatchesQuery, type ManualMatchBody } from '../matches/matches.schemas.js';
import { matchesReviewService } from '../matches/matches.review.service.js';
import { matchesService } from '../matches/matches.service.js';
import { alertsService } from '../alerts/alerts.service.js';
import { listAlertsQuery, type ListAlertsQuery } from '../alerts/alerts.schemas.js';
import { transactionsService } from '../transactions/transactions.service.js';
import { listFreeTxQuery, type ListFreeTxQuery } from '../transactions/transactions.schemas.js';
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
  const listMatches: RequestHandler = async (req, res) => {
    res.json({ data: await matchesService.listForReconciliation(actor(req).businessId, String(req.params.id), req.query as unknown as ListMatchesQuery) });
  };
  const listAlerts: RequestHandler = async (req, res) => {
    res.json({ data: await alertsService.listForReconciliation(actor(req).businessId, String(req.params.id), req.query as unknown as ListAlertsQuery) });
  };
  const listFree: RequestHandler = async (req, res) => {
    res.json({ data: await transactionsService.listFree(actor(req).businessId, String(req.params.id), req.query as unknown as ListFreeTxQuery) });
  };
  const createManual: RequestHandler = async (req, res) => {
    const a = actor(req);
    const out = await matchesReviewService.createManual({ ...a, requestId: String(req.id) }, String(req.params.id), req.body as ManualMatchBody);
    res.status(201).json({ data: out });
  };
  r.post('/:id/matches', validate({ params: idParams, body: manualMatchBody }), createManual);
  r.get('/:id/matches', validate({ params: idParams, query: listMatchesQuery }), listMatches);
  r.get('/:id/alerts', validate({ params: idParams, query: listAlertsQuery }), listAlerts);
  r.get('/:id/transactions', validate({ params: idParams, query: listFreeTxQuery }), listFree);
  r.post('/', validate({ body: createReconciliationBody }), create);
  r.post('/:id/rerun', validate({ params: idParams, body: rerunBody }), rerun);
  r.get('/:id', validate({ params: idParams }), get);
  return r;
}
