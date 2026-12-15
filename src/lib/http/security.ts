import type { RequestHandler } from 'express';
import cors from 'cors';
import { Errors } from './errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** CORS con lista blanca exacta y credenciales (cookie de sesión). Nunca `*`. */
export function corsWhitelist(origins: string[]): RequestHandler {
  const allowed = new Set(origins);
  return cors({
    origin: (origin, cb) => cb(null, origin !== undefined && allowed.has(origin)),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'X-Request-Id', 'Idempotency-Key'],
    exposedHeaders: ['X-Request-Id', 'Location', 'Retry-After'],
    maxAge: 600,
  });
}

/**
 * Defensa extra contra CSRF (04, fila CORS): en métodos que mutan, si llega Origin
 * debe estar en la lista blanca. Complementa SameSite=strict.
 */
export function verifyOrigin(origins: string[]): RequestHandler {
  const allowed = new Set(origins);
  return (req, _res, next) => {
    const origin = req.headers.origin;
    if (!SAFE_METHODS.has(req.method) && origin !== undefined && !allowed.has(origin)) {
      next(Errors.forbidden('Origen no permitido'));
      return;
    }
    next();
  };
}
