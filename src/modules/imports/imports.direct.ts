import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { declaredFileType, MIME_TYPES } from '../../lib/files/upload.js';
import { AppError, Errors } from '../../lib/http/errors.js';
import type { DirectUploads } from '../../lib/storage/direct.js';
import type { Storage } from '../../lib/storage/index.js';
import { periodsRepo } from '../periods/periods.repo.js';
import { actor } from './imports.controller.js';
import type { DirectTokenBody, RegisterDirectBody } from './imports.schemas.js';
import { resolveOpenPeriod, resolveTemplate, type Actor, type ImportsService } from './imports.service.js';

/**
 * Subida directa del navegador a Vercel Blob (V1.3): supera el límite de cuerpo de las Functions
 * (4,5 MB) sin subir el máximo de 20 MB.
 *
 * 1. `token`: el servidor fija la ruta `uploads/d-{userId}-{periodId}-{uuid}.{ext}` y firma un
 *    permiso de un solo objeto (tamaño, tipos y 5 min). El navegador no elige la ruta.
 * 2. `register`: comprueba que la ruta es del usuario y del período, la reclama una sola vez,
 *    confirma tamaño y tipo con `head`, la descarga y pasa por `imports.create` (mismas revisiones de
 *    magic bytes, macros y zip bomb que el multipart). Si se rechaza, el blob se borra.
 *
 * No usa `onUploadCompleted`: no hay callback de Blob en local ni hace falta.
 */
export interface DirectImportsDeps {
  /** Sin él (STORAGE_DRIVER=disk) las rutas responden 409 DIRECT_UPLOAD_DISABLED. */
  direct?: DirectUploads | undefined;
  uploads: Storage;
  redis: Pick<Redis, 'set' | 'del'>;
  imports: Pick<ImportsService, 'create'>;
  maxMb: number;
}

const TOKEN_TTL_SEC = 300;
/** Más que la vida del blob sin registrar (`ttlDays: 1`): una ruta nunca se registra dos veces. */
const CLAIM_TTL_SEC = 2 * 86_400;
const DIRECT_KEY =
  /^d-([0-9a-f]{24})-([0-9a-f]{24})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(csv|xlsx)$/;
const ALLOWED_TYPES = [...MIME_TYPES];

const baseType = (contentType: string) => (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();

async function hashFile(path: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), size };
}

export function createDirectImportsService(deps: DirectImportsDeps) {
  const maxBytes = deps.maxMb * 1024 * 1024;
  const direct = (): DirectUploads => {
    if (!deps.direct) throw Errors.directUploadDisabled();
    return deps.direct;
  };

  /** Ya reclamada y del usuario: tipo y tamaño reales, copia local y el mismo `create` del multipart. */
  async function ingest(actor: Actor, d: DirectUploads, key: string, body: RegisterDirectBody, requestId?: string) {
    const info = await d.stat(key);
    if (!info) throw Errors.notFound('La subida no existe o ya caducó');
    if (info.size > maxBytes) throw Errors.fileTooLarge(deps.maxMb);
    if (!MIME_TYPES.has(baseType(info.contentType))) throw Errors.unsupportedFile();
    const copy = await deps.uploads.localCopy(key);
    try {
      const { sha256, size } = await hashFile(copy.path);
      if (size > maxBytes) throw Errors.fileTooLarge(deps.maxMb);
      const { source, templateId, periodId, periodKey } = body;
      return await deps.imports.create(
        actor,
        { path: copy.path, filename: randomUUID(), originalname: body.fileName, size, sha256, mimetype: baseType(info.contentType) },
        { source, templateId, ...(periodId ? { periodId } : { periodKey }) },
        requestId,
      );
    } finally {
      await copy.release().catch(() => undefined);
    }
  }

  return {
    ensureEnabled(): void {
      direct();
    },

    /** POST /imports/direct/token: permiso de subida de un solo objeto, con la ruta fijada aquí. */
    async token(actor: Actor, body: DirectTokenBody) {
      const d = direct();
      const type = declaredFileType(body.fileName);
      if (!type || !MIME_TYPES.has(baseType(body.contentType))) throw Errors.unsupportedFile();
      if (body.size > maxBytes) throw Errors.fileTooLarge(deps.maxMb);
      await resolveTemplate(actor, body, type);
      const period = await resolveOpenPeriod(actor, body);
      const key = `d-${actor.userId}-${period._id.toString()}-${randomUUID()}.${type}`;
      const grant = await d.grant(key, { maxBytes, contentTypes: ALLOWED_TYPES, ttlSec: TOKEN_TTL_SEC });
      return { ...grant, maximumSizeInBytes: maxBytes, allowedContentTypes: ALLOWED_TYPES };
    },

    /** POST /imports/direct: registra (una sola vez) lo subido con el permiso y lo encola. */
    async register(actor: Actor, body: RegisterDirectBody, requestId?: string) {
      const d = direct();
      const key = d.keyOf(body.pathname);
      const m = key ? DIRECT_KEY.exec(key) : null;
      if (!key || !m) throw Errors.validation([{ path: 'pathname', message: 'Ruta de subida no válida' }]);
      const [, ownerId, periodId, ext] = m;
      if (ownerId !== actor.userId) throw Errors.forbidden('La subida no pertenece a tu sesión');
      if (declaredFileType(body.fileName) !== ext) {
        throw Errors.validation([{ path: 'fileName', message: 'La extensión no coincide con la subida' }]);
      }
      const period = body.periodId
        ? await periodsRepo.findById(actor.businessId, body.periodId)
        : await periodsRepo.ensureByKey(actor.businessId, body.periodKey ?? '');
      if (!period) throw Errors.notFound('Período no encontrado');
      if (period._id.toString() !== periodId) throw Errors.forbidden('La subida no corresponde a este período');

      const claim = `cf:direct-upload:${key}`;
      if ((await deps.redis.set(claim, actor.userId, 'EX', CLAIM_TTL_SEC, 'NX')) !== 'OK') {
        throw Errors.conflict('Esta subida ya se registró');
      }
      try {
        const out = await ingest(actor, d, key, body, requestId);
        // `create` ya guardó su copia con nombre UUID: el original sobra.
        await deps.uploads.delete(key).catch(() => undefined);
        return out;
      } catch (err) {
        if (err instanceof AppError && err.status < 500) {
          // Rechazada (tipo, macros, plantilla, duplicado, período cerrado…): no se reintenta.
          await deps.uploads.delete(key).catch(() => undefined);
        } else {
          // Fallo transitorio: se libera la reclamación para poder reintentar con el mismo blob.
          await deps.redis.del(claim).catch(() => undefined);
        }
        throw err;
      }
    },
  };
}

export type DirectImportsService = ReturnType<typeof createDirectImportsService>;

export function createDirectImportsController(service: DirectImportsService) {
  /** Antes de validar el cuerpo: el frontend detecta el modo disco sin armar la petición completa. */
  const enabled: RequestHandler = (_req, _res, next) => {
    service.ensureEnabled();
    next();
  };
  const token: RequestHandler = async (req, res) => {
    res.status(201).json({ data: await service.token(actor(req), req.body as DirectTokenBody) });
  };
  const register: RequestHandler = async (req, res) => {
    const out = await service.register(actor(req), req.body as RegisterDirectBody, String(req.id));
    res.status(202).location(`/api/v1/jobs/${out.jobId}`).json({ data: out });
  };
  return { enabled, token, register };
}
