import { Router } from 'express';
import { validate } from '../../lib/http/validate.js';
import { idParams } from '../../lib/http/schemas.js';
import { requireRole } from '../auth/auth.middleware.js';
import { aliasesController as ctrl } from './aliases.controller.js';
import { createAliasBody, listAliasesQuery } from './aliases.schemas.js';

/** Se monta detrás de requireAuth. Leer: cualquier rol. Crear/borrar: solo `owner`. */
export function aliasesRoutes(): Router {
  const r = Router();
  r.get('/', validate({ query: listAliasesQuery }), ctrl.list);
  r.post('/', requireRole('owner'), validate({ body: createAliasBody }), ctrl.create);
  r.delete('/:id', requireRole('owner'), validate({ params: idParams }), ctrl.remove);
  return r;
}
