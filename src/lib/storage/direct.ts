import { BlobNotFoundError, head } from '@vercel/blob';
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client';
import { assertKey } from './types.js';

/** Permiso para que el navegador suba UN objeto, con la ruta fijada por el servidor. */
export interface DirectUploadGrant {
  pathname: string;
  clientToken: string;
  validUntil: number;
}

export interface DirectUploadLimits {
  maxBytes: number;
  contentTypes: string[];
  ttlSec: number;
}

/**
 * Subida directa del navegador al almacén (sin pasar el archivo por la Function).
 * Opera sobre el mismo prefijo que el `Storage` de subidas: una clave de aquí es una clave de allí.
 */
export interface DirectUploads {
  /** Clave del almacén de subidas a la que apunta `pathname`, o `null` si está fuera del prefijo. */
  keyOf(pathname: string): string | null;
  grant(key: string, limits: DirectUploadLimits): Promise<DirectUploadGrant>;
  /** Tamaño y tipo que registró el almacén, o `null` si no existe. */
  stat(key: string): Promise<{ size: number; contentType: string } | null>;
}

/** Vercel Blob: token de cliente firmado con el token RW, limitado a un pathname, tamaño, tipos y tiempo. */
export class BlobDirectUploads implements DirectUploads {
  constructor(
    private readonly prefix: string,
    private readonly token: string,
  ) {}

  private pathname(key: string): string {
    return `${this.prefix}/${assertKey(key)}`;
  }

  keyOf(pathname: string): string | null {
    const base = `${this.prefix}/`;
    if (!pathname.startsWith(base)) return null;
    const key = pathname.slice(base.length);
    try {
      return assertKey(key);
    } catch {
      return null;
    }
  }

  async grant(key: string, limits: DirectUploadLimits): Promise<DirectUploadGrant> {
    const pathname = this.pathname(key);
    const validUntil = Date.now() + limits.ttlSec * 1000;
    const clientToken = await generateClientTokenFromReadWriteToken({
      token: this.token,
      pathname,
      maximumSizeInBytes: limits.maxBytes,
      allowedContentTypes: limits.contentTypes,
      validUntil,
      addRandomSuffix: false,
      allowOverwrite: false,
      // Si nunca se registra, el propio Blob lo borra (el barrido de `maintenance` solo mira UUID).
      ttlDays: 1,
    });
    return { pathname, clientToken, validUntil };
  }

  async stat(key: string): Promise<{ size: number; contentType: string } | null> {
    try {
      const b = await head(this.pathname(key), { token: this.token });
      return { size: b.size, contentType: b.contentType };
    } catch (err) {
      if (err instanceof BlobNotFoundError) return null;
      throw err;
    }
  }
}
