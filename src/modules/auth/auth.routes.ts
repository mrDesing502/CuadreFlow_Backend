import { Router, type RequestHandler } from 'express';
import { validate } from '../../lib/http/validate.js';
import { loginBody } from './auth.schemas.js';
import type { createAuthController } from './auth.controller.js';

type Controller = ReturnType<typeof createAuthController>;

/** Rutas públicas: lo único accesible sin sesión dentro de /api/v1. */
export function authPublicRoutes(ctrl: Controller, loginLimiter: RequestHandler): Router {
  const r = Router();
  r.post('/login', loginLimiter, validate({ body: loginBody }), ctrl.login);
  return r;
}

/** Rutas que requieren sesión (se montan detrás de requireAuth). */
export function authPrivateRoutes(ctrl: Controller): Router {
  const r = Router();
  r.post('/logout', ctrl.logout);
  r.get('/me', ctrl.me);
  return r;
}
