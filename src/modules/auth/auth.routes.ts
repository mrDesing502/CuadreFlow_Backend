import { Router, type RequestHandler } from 'express';
import { validate } from '../../lib/http/validate.js';
import { logLoginFailure } from './auth.middleware.js';
import { loginBody } from './auth.schemas.js';
import type { createAuthController } from './auth.controller.js';

type Controller = ReturnType<typeof createAuthController>;

/**
 * Rutas públicas: lo único accesible sin sesión dentro de /api/v1.
 * Orden del login: límite por IP → zod → límite por cuenta (necesita el correo ya validado) → controller.
 */
export function authPublicRoutes(ctrl: Controller, ipLimiter: RequestHandler, accountLimiter: RequestHandler): Router {
  const r = Router();
  r.post('/login', ipLimiter, validate({ body: loginBody }), accountLimiter, ctrl.login, logLoginFailure);
  return r;
}

/** Rutas que requieren sesión (se montan detrás de requireAuth). */
export function authPrivateRoutes(ctrl: Controller): Router {
  const r = Router();
  r.post('/logout', ctrl.logout);
  r.get('/me', ctrl.me);
  return r;
}
