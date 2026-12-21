import { BlobNotFoundError, head, issueSignedToken, parseStoreIdFromDelegationToken, presignUrl } from '@vercel/blob';
import { blobAuth } from './blobAuth.js';
import { assertKey } from './types.js';

/** Permiso para que el navegador suba UN objeto, con la ruta fijada por el servidor. */
export interface DirectUploadGrant {
  pathname: string;
  /** URL prefirmada: quien la tenga puede subir ese objeto hasta `validUntil`. */
  uploadUrl: string;
  method: 'PUT';
  /** Cabeceras que el navegador debe enviar en el PUT (sin secretos). */
  headers: Record<string, string>;
  validUntil: number;
}

export interface DirectUploadLimits {
  maxBytes: number;
  contentTypes: string[];
  /** Tipo declarado del archivo que se va a subir. */
  contentType: string;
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

/** Versión de la API de Blob que usa el SDK (`x-api-version`). */
const BLOB_API_VERSION = '13';

/** Vercel Blob: URL de PUT prefirmada, limitada a un pathname, tamaño, tipos y tiempo (token RW u OIDC). */
export class BlobDirectUploads implements DirectUploads {
  constructor(
    private readonly prefix: string,
    private readonly token?: string,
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
    const constraints = { maximumSizeInBytes: limits.maxBytes, allowedContentTypes: limits.contentTypes };
    const signed = await issueSignedToken({
      pathname,
      operations: ['put'],
      validUntil,
      ...constraints,
      ...blobAuth(this.token),
    });
    const { presignedUrl } = await presignUrl(signed, {
      operation: 'put',
      pathname,
      validUntil,
      access: 'private',
      ...constraints,
      addRandomSuffix: false,
      allowOverwrite: false,
      // Si nunca se registra, el propio Blob lo borra (el barrido de `maintenance` solo mira UUID).
      ttlDays: 1,
    });
    const headers = {
      'x-api-version': BLOB_API_VERSION,
      'x-content-type': limits.contentType,
      'x-vercel-blob-access': 'private',
      'x-vercel-blob-store-id': parseStoreIdFromDelegationToken(signed.delegationToken),
    };
    return { pathname, uploadUrl: presignedUrl, method: 'PUT', headers, validUntil };
  }

  async stat(key: string): Promise<{ size: number; contentType: string } | null> {
    try {
      const b = await head(this.pathname(key), blobAuth(this.token));
      return { size: b.size, contentType: b.contentType };
    } catch (err) {
      if (err instanceof BlobNotFoundError) return null;
      throw err;
    }
  }
}
