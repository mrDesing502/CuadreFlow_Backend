export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'NOT_READY'
  | 'INTERNAL_ERROR';

export interface ErrorDetail {
  path?: string;
  message: string;
}

/** Error de dominio con código estable para el frontend (01 §3.2). */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details: ErrorDetail[] = [],
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const Errors = {
  unauthorized: () => new AppError(401, 'UNAUTHORIZED', 'Se requiere iniciar sesión'),
  invalidCredentials: () => new AppError(401, 'UNAUTHORIZED', 'Usuario o contraseña incorrectos'),
  forbidden: (msg = 'No tienes permiso para esta acción') => new AppError(403, 'FORBIDDEN', msg),
  notFound: (msg = 'Recurso no encontrado') => new AppError(404, 'NOT_FOUND', msg),
  validation: (details: ErrorDetail[], msg = 'La petición no es válida') =>
    new AppError(400, 'VALIDATION_ERROR', msg, details),
  rateLimited: () => new AppError(429, 'RATE_LIMITED', 'Demasiadas peticiones, intenta más tarde'),
  notReady: () => new AppError(503, 'NOT_READY', 'El servicio no está listo'),
};
