/**
 * Error de *datos* del archivo (no transitorio): en el API se traduce a 4xx y en el worker a
 * UnrecoverableError (no se reintenta). El mensaje es genérico: nunca incluye contenido del archivo.
 */
export type DataErrorCode =
  | 'UNSUPPORTED_FILE'
  | 'ZIP_LIMIT'
  | 'FILE_LIMIT'
  | 'TEMPLATE_MISMATCH'
  | 'NO_VALID_ROWS'
  | 'TOO_MANY_REJECTED';

export class DataError extends Error {
  constructor(
    public readonly code: DataErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DataError';
  }
}
