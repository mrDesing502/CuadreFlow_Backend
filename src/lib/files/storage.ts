import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { StorageEngine } from 'multer';

/** Archivo subido + SHA-256 calculado al vuelo (02 §3.1). */
export interface UploadedFile extends Express.Multer.File {
  sha256: string;
}

/** Crea el directorio temporal con permisos 0700 (04, path traversal / retención). */
export async function ensureUploadDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

export async function removeFileQuietly(path: string | undefined): Promise<void> {
  if (!path) return;
  try {
    await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * Storage de multer: nombre `randomUUID()` (nunca el original), `wx` + 0600 y hash SHA-256
 * calculado mientras se escribe, sin releer el archivo.
 */
export function hashingDiskStorage(dir: string): StorageEngine {
  return {
    _handleFile(_req, file, cb) {
      const filename = randomUUID();
      const path = join(dir, filename);
      const hash = createHash('sha256');
      let size = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _enc, done) {
          hash.update(chunk);
          size += chunk.length;
          done(null, chunk);
        },
      });
      // Se recrea si la limpieza del sistema borró el temporal mientras el proceso seguía vivo.
      const write = async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await pipeline(file.stream, meter, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
      };
      write().then(
        () => {
          const info: Partial<UploadedFile> = { destination: dir, filename, path, size, sha256: hash.digest('hex') };
          cb(null, info);
        },
        (err: unknown) => {
          void removeFileQuietly(path).finally(() => cb(err));
        },
      );
    },
    _removeFile(_req, file, cb) {
      removeFileQuietly(file.path).then(
        () => cb(null),
        (err: unknown) => cb(err as Error),
      );
    },
  };
}
