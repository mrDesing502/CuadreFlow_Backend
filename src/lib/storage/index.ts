import type { Env } from '../../config/env.js';
import { BlobStorage } from './blob.js';
import { DiskStorage } from './disk.js';
import type { Storage } from './types.js';

export type { LocalCopy, Storage, StoredObject } from './types.js';
export { BlobStorage, DiskStorage };

export interface Storages {
  /** Archivos crudos subidos (antes UPLOAD_DIR). */
  uploads: Storage;
  /** Exportaciones generadas (antes EXPORT_DIR). */
  exports: Storage;
  /** Con `disk` crea los directorios (0700); con `blob` no hace nada. */
  init(): Promise<void>;
}

export type StorageEnv = Pick<Env, 'STORAGE_DRIVER' | 'BLOB_READ_WRITE_TOKEN' | 'UPLOAD_DIR' | 'EXPORT_DIR'>;

export function createStorages(env: StorageEnv): Storages {
  if (env.STORAGE_DRIVER === 'blob') {
    // Sin token, el SDK se autentica con OIDC y BLOB_STORE_ID (lo garantiza `env.ts`).
    const token = env.BLOB_READ_WRITE_TOKEN;
    return { uploads: new BlobStorage('uploads', token), exports: new BlobStorage('exports', token), init: async () => undefined };
  }
  const uploads = new DiskStorage(env.UPLOAD_DIR);
  const exports = new DiskStorage(env.EXPORT_DIR);
  return {
    uploads,
    exports,
    init: async () => {
      await uploads.ensure();
      await exports.ensure();
    },
  };
}
