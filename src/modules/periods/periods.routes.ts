import { Router } from 'express';
import { validate } from '../../lib/http/validate.js';
import { idParams } from '../../lib/http/schemas.js';
import { requireRole } from '../auth/auth.middleware.js';
import { periodsController as ctrl, closeHandler, reopenHandler } from './periods.controller.js';
import type { PeriodsCloseService } from './periods.service.js';
import { closePeriodBody, createPeriodBody, listPeriodsQuery, reopenPeriodBody } from './periods.schemas.js';

/** Se monta detrás de requireAuth. Leer y crear: cualquier rol. */
export function periodsRoutes(closeService: PeriodsCloseService): Router {
  const r = Router();
  r.get('/', validate({ query: listPeriodsQuery }), ctrl.list);
  r.post('/', validate({ body: createPeriodBody }), ctrl.create);
  r.get('/:id', validate({ params: idParams }), ctrl.get);
  // Cerrar: solo owner. 202 + Location al job de cierre.
  r.post('/:id/close', requireRole('owner'), validate({ params: idParams, body: closePeriodBody }), closeHandler(closeService));
  // Reabrir: solo owner, con motivo; el período siguiente no puede estar cerrado.
  r.post('/:id/reopen', requireRole('owner'), validate({ params: idParams, body: reopenPeriodBody }), reopenHandler(closeService));
  return r;
}
