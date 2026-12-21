import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  BlobNotFoundError,
  del,
  get,
  getDownloadUrl,
  head,
  issueSignedToken,
  list,
  presignUrl,
  put,
} from '@vercel/blob';
import { blobAuth } from './blobAuth.js';
import { assertKey, type LocalCopy, type Storage, type StoredObject } from './types.js';

/** Vercel Blob con acceso privado (el store debe crearse como privado). */
export class BlobStorage implements Storage {
  constructor(
    private readonly prefix: string,
    private readonly token?: string,
  ) {}

  private pathname(key: string): string {
    return `${this.prefix}/${assertKey(key)}`;
  }

  async put(key: string, body: Buffer | Readable, opts: { contentType?: string } = {}): Promise<void> {
    await put(this.pathname(key), body, {
      access: 'private',
      ...blobAuth(this.token),
      addRandomSuffix: false,
      allowOverwrite: true,
      ...(opts.contentType ? { contentType: opts.contentType } : {}),
    });
  }

  async open(key: string): Promise<{ stream: Readable; size: number } | null> {
    // Sin caché de CDN: un export reintentado sobrescribe la misma clave.
    const res = await get(this.pathname(key), { access: 'private', ...blobAuth(this.token), useCache: false });
    if (res?.statusCode !== 200) return null;
    return { stream: Readable.fromWeb(res.stream as Parameters<typeof Readable.fromWeb>[0]), size: res.blob.size };
  }

  /** Descarga a un directorio temporal propio (0700) que `release` borra. */
  async localCopy(key: string): Promise<LocalCopy> {
    const found = await this.open(key);
    if (!found) throw Object.assign(new Error('El archivo no existe en el almacenamiento'), { code: 'ENOENT' });
    const dir = await mkdtemp(join(tmpdir(), 'cf-blob-'));
    const path = join(dir, key);
    const release = () => rm(dir, { recursive: true, force: true });
    try {
      await pipeline(found.stream, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    } catch (err) {
      await release().catch(() => undefined);
      throw err;
    }
    return { path, release };
  }

  /** URL firmada de solo lectura, limitada a este objeto; `download=1` fuerza la descarga como adjunto. */
  async signedUrl(key: string, ttlSec: number): Promise<string | null> {
    const pathname = this.pathname(key);
    try {
      await head(pathname, blobAuth(this.token));
    } catch (err) {
      if (err instanceof BlobNotFoundError) return null;
      throw err;
    }
    const validUntil = Date.now() + ttlSec * 1000;
    const signed = await issueSignedToken({ pathname, operations: ['get'], validUntil, ...blobAuth(this.token) });
    const { presignedUrl } = await presignUrl(signed, {
      operation: 'get',
      pathname,
      validUntil,
      access: 'private',
      useCache: false,
    });
    return getDownloadUrl(presignedUrl);
  }

  async delete(key: string): Promise<boolean> {
    const pathname = this.pathname(key);
    try {
      await head(pathname, blobAuth(this.token));
    } catch (err) {
      if (err instanceof BlobNotFoundError) return false;
      throw err;
    }
    await del(pathname, blobAuth(this.token));
    return true;
  }

  async list(): Promise<StoredObject[]> {
    const prefix = `${this.prefix}/`;
    const out: StoredObject[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, ...blobAuth(this.token), ...(cursor ? { cursor } : {}) });
      for (const b of page.blobs) out.push({ key: b.pathname.slice(prefix.length), mtimeMs: b.uploadedAt.getTime() });
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return out;
  }
}
