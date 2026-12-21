import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ensureUploadDir, removeFileQuietly } from '../files/storage.js';
import { assertKey, type LocalCopy, type Storage, type StoredObject } from './types.js';

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

/** Directorio local 0700 con archivos 0600; se escribe en `{clave}.tmp` y se renombra. */
export class DiskStorage implements Storage {
  constructor(private readonly dir: string) {}

  private path(key: string): string {
    return join(this.dir, assertKey(key));
  }

  /** Crea el directorio al arrancar. `put` no lo crea: si desaparece, el error es visible. */
  async ensure(): Promise<void> {
    await ensureUploadDir(this.dir);
  }

  async put(key: string, body: Buffer | Readable): Promise<void> {
    const path = this.path(key);
    const tmp = `${path}.tmp`;
    try {
      await pipeline(Buffer.isBuffer(body) ? Readable.from([body]) : body, createWriteStream(tmp, { mode: 0o600 }));
      await rename(tmp, path);
    } catch (err) {
      await removeFileQuietly(tmp).catch(() => undefined);
      throw err;
    }
  }

  async open(key: string): Promise<{ stream: Readable; size: number } | null> {
    const path = this.path(key);
    const st = await stat(path).catch(() => null);
    return st?.isFile() ? { stream: createReadStream(path), size: st.size } : null;
  }

  /** El propio archivo, sin copiar; si no existe, falla quien lo abra (ENOENT). */
  async localCopy(key: string): Promise<LocalCopy> {
    return { path: this.path(key), release: async () => undefined };
  }

  async delete(key: string): Promise<boolean> {
    const path = this.path(key);
    if (!(await stat(path).catch(() => null))?.isFile()) return false;
    await removeFileQuietly(path);
    return true;
  }

  async list(): Promise<StoredObject[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
    const out: StoredObject[] = [];
    for (const key of names) {
      const st = await stat(join(this.dir, key)).catch(() => null);
      if (st?.isFile()) out.push({ key, mtimeMs: st.mtimeMs });
    }
    return out;
  }
}
