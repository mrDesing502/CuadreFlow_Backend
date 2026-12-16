import type { RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { aliasesService } from './aliases.service.js';
import type { CreateAliasBody, ListAliasesQuery } from './aliases.schemas.js';

const auth = (req: Parameters<RequestHandler>[0]) => {
  if (!req.auth) throw Errors.unauthorized();
  return req.auth;
};

export const aliasesController = {
  list: (async (req, res) => {
    res.json({ data: await aliasesService.list(auth(req).businessId, req.query as unknown as ListAliasesQuery) });
  }) satisfies RequestHandler,
  create: (async (req, res) => {
    const a = auth(req);
    res.status(201).json({ data: await aliasesService.create(a.businessId, a.userId, req.body as CreateAliasBody) });
  }) satisfies RequestHandler,
  remove: (async (req, res) => {
    await aliasesService.remove(auth(req).businessId, String(req.params.id));
    res.status(204).end();
  }) satisfies RequestHandler,
};
