import { createHash } from 'node:crypto';
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { AppError, Errors } from '../../lib/http/errors.js';
import { normalizeEmail } from '../users/users.repo.js';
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
    // Se relee el usuario: un usuario desactivado pierde el acceso al instante,
    // y una sesión anterior al último cambio de contraseña (sessionVersion) deja de valer.
    const user = await usersService.findActiveById(session.userId);
    if (!user || (user.sessionVersion ?? 0) !== session.sv) {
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

/** SHA-256 del correo del login, normalizado como en la búsqueda del usuario. */
export function loginEmailHash(req: Request): string {
  const email: unknown = (req.body as { email?: unknown } | undefined)?.email;
  return createHash('sha256').update(typeof email === 'string' ? normalizeEmail(email) : '').digest('hex');
}

/** Registra cada login rechazado (credenciales o límite) con IP y hash del correo; nunca el correo ni la contraseña. */
export const logLoginFailure: ErrorRequestHandler = (err, req, _res, next) => {
  if (err instanceof AppError && (err.status === 401 || err.status === 429)) {
    req.log.warn({ ip: req.ip, emailHash: loginEmailHash(req), code: err.code }, 'login fallido');
  }
  next(err);
};

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth || !roles.includes(req.auth.role)) throw Errors.forbidden();
    next();
  };
}
