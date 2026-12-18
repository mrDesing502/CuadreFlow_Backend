import type { RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { periodsService, type PeriodsCloseService } from './periods.service.js';
import type { ClosePeriodBody, CreatePeriodBody, ListPeriodsQuery, ReopenPeriodBody } from './periods.schemas.js';

const auth = (req: Parameters<RequestHandler>[0]) => {
  if (!req.auth) throw Errors.unauthorized();
  return req.auth;
};

export const periodsController = {
  list: (async (req, res) => {
    res.json({ data: await periodsService.list(auth(req).businessId, req.query as unknown as ListPeriodsQuery) });
  }) satisfies RequestHandler,
  create: (async (req, res) => {
    const a = auth(req);
    const data = await periodsService.create(
      { businessId: a.businessId, userId: a.userId, requestId: String(req.id) },
      req.body as CreatePeriodBody,
    );
    res.status(201).json({ data });
  }) satisfies RequestHandler,
  get: (async (req, res) => {
    res.json({ data: await periodsService.get(auth(req).businessId, String(req.params.id)) });
  }) satisfies RequestHandler,
};

export const closeHandler =
  (service: PeriodsCloseService): RequestHandler =>
  async (req, res) => {
    const a = auth(req);
    const out = await service.close(
      { businessId: a.businessId, userId: a.userId, requestId: String(req.id) },
      String(req.params.id),
      req.body as ClosePeriodBody,
    );
    res.status(202).location(`/api/v1/jobs/${out.jobId}`).json({ data: out });
  };

export const reopenHandler =
  (service: PeriodsCloseService): RequestHandler =>
  async (req, res) => {
    const a = auth(req);
    const data = await service.reopen(
      { businessId: a.businessId, userId: a.userId, requestId: String(req.id) },
      String(req.params.id),
      req.body as ReopenPeriodBody,
    );
    res.json({ data });
  };
