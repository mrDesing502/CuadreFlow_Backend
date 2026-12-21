import type { Readable } from 'node:stream';

/**
 * Almacén de archivos (subidas crudas y exportaciones) con claves planas: el UUID de la subida o
 * `{exportId}.{formato}`. Cubre justo lo que la API y los workers hacían antes con el disco.
 */
export interface Storage {
  /** Crea o reemplaza el objeto; nunca queda a medias bajo `key`. */
  put(key: string, body: Buffer | Readable, opts?: { contentType?: string }): Promise<void>;
  /** Stream y tamaño, o `null` si no existe. */
  open(key: string): Promise<{ stream: Readable; size: number } | null>;
  /** Ruta local para los lectores que necesitan un archivo (yauzl, CSV). Hay que llamar a `release`. */
  localCopy(key: string): Promise<LocalCopy>;
  /** Enlace temporal de descarga directa, o `null` si no existe. Sin implementar: se hace stream con `open`. */
  signedUrl?(key: string, ttlSec: number): Promise<string | null>;
  /** `true` si existía. */
  delete(key: string): Promise<boolean>;
  /** Todos los objetos, con su fecha de modificación (barridos de huérfanos). */
  list(): Promise<StoredObject[]>;
}

export interface LocalCopy {
  path: string;
  release(): Promise<void>;
}

export interface StoredObject {
  key: string;
  mtimeMs: number;
}

/** Sin separadores ni punto inicial: una clave no puede salir de su directorio o prefijo. */
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertKey(key: string): string {
  if (!KEY.test(key)) throw new Error('Clave de almacenamiento no válida');
  return key;
}
