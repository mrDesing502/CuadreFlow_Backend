import type { RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { usersService } from '../users/users.service.js';
import type { Role } from '../users/users.model.js';
import type { SessionStore } from './session.store.js';
import './auth.types.js';

export const SESSION_COOKIE = '__Host-cf_sid';

/** Deny-by-default: todo lo montado detrás exige sesión válida y usuario activo. */
export function requireAuth(sessions: SessionStore): RequestHandler {
  return async (req, _res, next) => {
    const token: unknown = req.cookies?.[SESSION_COOKIE];
    if (typeof token !== 'string') throw Errors.unauthorized();
    const session = await sessions.get(token);
    if (!session) throw Errors.unauthorized();
    // Se relee el usuario: un usuario desactivado pierde el acceso al instante.
    const user = await usersService.findActiveById(session.userId);
    if (!user) {
      await sessions.destroy(token);
      throw Errors.unauthorized();
    }
    req.auth = {
      userId: user._id.toString(),
      businessId: user.businessId.toString(),
      role: user.role,
      sessionToken: token,
    };
    next();
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth || !roles.includes(req.auth.role)) throw Errors.forbidden();
    next();
  };
}
