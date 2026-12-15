import { Router } from 'express';
import { validate } from '../../lib/http/validate.js';
import { idParams } from '../../lib/http/schemas.js';
import { requireRole } from '../auth/auth.middleware.js';
import { templatesController as ctrl } from './templates.controller.js';
import { createTemplateBody, listTemplatesQuery, updateTemplateBody } from './templates.schemas.js';

/** Se monta detrás de requireAuth. Leer: cualquier rol. Crear/editar/borrar: solo `owner`. */
export function templatesRoutes(): Router {
  const r = Router();
  r.get('/', validate({ query: listTemplatesQuery }), ctrl.list);
  r.get('/:id', validate({ params: idParams }), ctrl.get);
  r.post('/', requireRole('owner'), validate({ body: createTemplateBody }), ctrl.create);
  r.patch('/:id', requireRole('owner'), validate({ params: idParams, body: updateTemplateBody }), ctrl.update);
  r.delete('/:id', requireRole('owner'), validate({ params: idParams }), ctrl.remove);
  return r;
}
