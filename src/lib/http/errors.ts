export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_FILE'
  | 'DUPLICATE_FILE'
  | 'PERIOD_CLOSED'
  | 'INVALID_STATE'
  | 'GONE'
  | 'TEMPLATE_MISMATCH'
  | 'DIRECT_UPLOAD_DISABLED'
  | 'SERVICE_UNAVAILABLE'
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
  conflict: (msg: string, details: ErrorDetail[] = []) => new AppError(409, 'CONFLICT', msg, details),
  fileTooLarge: (maxMb: number) =>
    new AppError(413, 'FILE_TOO_LARGE', `El archivo supera el máximo permitido (${maxMb} MB)`),
  unsupportedFile: (msg = 'Tipo de archivo no permitido: solo .csv o .xlsx válidos') =>
    new AppError(415, 'UNSUPPORTED_FILE', msg),
  duplicateFile: (importId: string) =>
    new AppError(409, 'DUPLICATE_FILE', 'Este archivo ya fue importado', [{ path: 'importId', message: importId }]),
  periodClosed: () => new AppError(409, 'PERIOD_CLOSED', 'El período está cerrado'),
  invalidState: (msg: string) => new AppError(409, 'INVALID_STATE', msg),
  gone: (msg: string) => new AppError(410, 'GONE', msg),
  templateMismatch: (details: ErrorDetail[]) =>
    new AppError(422, 'TEMPLATE_MISMATCH', 'La plantilla no encaja con las columnas del archivo', details),
  directUploadDisabled: () =>
    new AppError(409, 'DIRECT_UPLOAD_DISABLED', 'La subida directa no está disponible en este servidor; usa POST /imports'),
  serviceUnavailable: (msg = 'Servicio no disponible, intenta más tarde') =>
    new AppError(503, 'SERVICE_UNAVAILABLE', msg),
};
