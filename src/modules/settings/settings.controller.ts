import type { RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { settingsService } from './settings.service.js';
import type { UpdateSettingsBody } from './settings.schemas.js';

const auth = (req: Parameters<RequestHandler>[0]) => {
  if (!req.auth) throw Errors.unauthorized();
  return req.auth;
};

export const settingsController = {
  get: (async (req, res) => {
    res.json({ data: await settingsService.get(auth(req).businessId) });
  }) satisfies RequestHandler,
  update: (async (req, res) => {
    const a = auth(req);
    res.json({ data: await settingsService.update({ businessId: a.businessId, userId: a.userId, requestId: String(req.id) }, req.body as UpdateSettingsBody) });
  }) satisfies RequestHandler,
};
