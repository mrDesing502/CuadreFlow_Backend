import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, Errors } from './errors.js';

interface BodyParserError {
  type?: string;
  status?: number;
}

function toAppError(err: unknown): AppError | null {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    return Errors.validation(err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  const bp = err as BodyParserError;
  if (bp && typeof bp === 'object') {
    if (bp.type === 'entity.too.large') {
      return new AppError(413, 'PAYLOAD_TOO_LARGE', 'El cuerpo de la petición es demasiado grande');
    }
    if (bp.type === 'entity.parse.failed') return Errors.validation([], 'JSON mal formado');
    if (typeof bp.type === 'string' && bp.status && bp.status >= 400 && bp.status < 500) {
      return Errors.validation([], 'Cuerpo de la petición no válido');
    }
  }
  return null;
}

/** Ruta inexistente. Va detrás de requireAuth en /api/v1 (deny-by-default: sin sesión es 401). */
export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(Errors.notFound('Ruta no encontrada'));
};

/** Handler global: formato único `{error:{code,message,details,requestId}}`, nunca expone stack. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const known = toAppError(err);
  const appErr = known ?? new AppError(500, 'INTERNAL_ERROR', 'Error interno del servidor');
  if (!known || appErr.status >= 500) {
    req.log?.error({ err }, 'error no controlado');
  }
  if (res.headersSent) return;
  res.status(appErr.status).json({
    error: {
      code: appErr.code,
      message: appErr.message,
      details: appErr.details,
      requestId: String(req.id ?? ''),
    },
  });
};
