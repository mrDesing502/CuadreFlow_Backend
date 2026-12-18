import { Router } from 'express';
import { validate } from '../../lib/http/validate.js';
import { requireRole } from '../auth/auth.middleware.js';
import { settingsController as ctrl } from './settings.controller.js';
import { updateSettingsBody } from './settings.schemas.js';

/** Se monta detrás de requireAuth. Leer: cualquier rol. Editar: solo `owner`. */
export function settingsRoutes(): Router {
  const r = Router();
  r.get('/', ctrl.get);
  r.put('/', requireRole('owner'), validate({ body: updateSettingsBody }), ctrl.update);
  return r;
}
