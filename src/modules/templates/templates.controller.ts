import type { RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { templatesService, toPublicTemplate } from './templates.service.js';
import type { ListTemplatesQuery, TemplateInput, UpdateTemplateBody } from './templates.schemas.js';

const auth = (req: Parameters<RequestHandler>[0]) => {
  if (!req.auth) throw Errors.unauthorized();
  return req.auth;
};

export const templatesController = {
  list: (async (req, res) => {
    res.json({ data: await templatesService.list(auth(req).businessId, req.query as ListTemplatesQuery) });
  }) satisfies RequestHandler,
  get: (async (req, res) => {
    const t = await templatesService.get(auth(req).businessId, String(req.params.id));
    res.json({ data: toPublicTemplate(t) });
  }) satisfies RequestHandler,
  create: (async (req, res) => {
    res.status(201).json({ data: await templatesService.create(auth(req).businessId, req.body as TemplateInput) });
  }) satisfies RequestHandler,
  update: (async (req, res) => {
    const out = await templatesService.update(auth(req).businessId, String(req.params.id), req.body as UpdateTemplateBody);
    res.json({ data: out });
  }) satisfies RequestHandler,
  remove: (async (req, res) => {
    await templatesService.remove(auth(req).businessId, String(req.params.id));
    res.status(204).end();
  }) satisfies RequestHandler,
};
