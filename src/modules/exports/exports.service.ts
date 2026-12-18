import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { Types } from 'mongoose';
import type { Queue } from 'bullmq';
import { Errors } from '../../lib/http/errors.js';
import { jobIds } from '../../lib/queue/queues.js';
import { activityService } from '../activity/activity.service.js';
import { periodsRepo } from '../periods/periods.repo.js';
import { reconciliationsRepo } from '../reconciliations/reconciliations.repo.js';
import type { ExportDoc, ExportFormat } from './exports.model.js';
import { exportsRepo } from './exports.repo.js';
import type { CreateExportBody } from './exports.schemas.js';

export interface ExportsDeps {
  exportQueue?: Pick<Queue, 'add'>;
  exportDir: string;
}

interface Actor {
  userId: string;
  businessId: string;
  requestId?: string;
}

const CONTENT_TYPES: Record<ExportFormat, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
};

export function toPublicExport(e: ExportDoc) {
  return {
    id: e._id.toString(),
    status: e.status,
    format: e.format,
    ...(e.sizeBytes != null ? { sizeBytes: e.sizeBytes } : {}),
    ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}),
    reconciliationId: e.reconciliationId.toString(),
    createdAt: e.createdAt,
  };
}

export interface DownloadInfo {
  stream: Readable;
  contentType: string;
  filename: string;
  size: number;
}

export function createExportsService(deps: ExportsDeps) {
  return {
    /** POST /reconciliations/:id/exports: exige corrida activa `done`; encola con el id del export. */
    async create(actor: Actor, reconciliationId: string, body: CreateExportBody) {
      const queue = deps.exportQueue;
      if (!queue) throw Errors.serviceUnavailable();
      const rec = await reconciliationsRepo.findById(actor.businessId, reconciliationId);
      if (!rec) throw Errors.notFound('Conciliación no encontrada');
      const run = rec.activeRunId ? await reconciliationsRepo.findRun(actor.businessId, rec.activeRunId.toString()) : null;
      if (run?.status !== 'done') throw Errors.invalidState('La conciliación no tiene una corrida terminada');

      const doc = await exportsRepo.create({
        businessId: new Types.ObjectId(actor.businessId),
        reconciliationId: rec._id,
        runId: run._id,
        periodId: rec.periodId,
        format: body.format,
        status: 'queued',
        createdBy: new Types.ObjectId(actor.userId),
      });
      const exportId = doc._id.toString();
      const jobId = jobIds.export({ exportId });
      try {
        await queue.add('export', { exportId, ...(actor.requestId ? { requestId: actor.requestId } : {}) }, { jobId });
      } catch {
        await exportsRepo.markFailed(doc._id, 'No se pudo encolar la exportación');
        throw Errors.serviceUnavailable();
      }
      await activityService.record({
        businessId: actor.businessId,
        userId: actor.userId,
        action: 'export.create',
        entityType: 'export',
        entityId: exportId,
        ...(actor.requestId ? { requestId: actor.requestId } : {}),
      });
      return { exportId, jobId };
    },

    async get(businessId: string, id: string) {
      const e = await exportsRepo.findById(businessId, id);
      if (!e) throw Errors.notFound('Exportación no encontrada');
      return toPublicExport(e);
    },

    /** Valida estado y archivo; la ruta sale solo de `EXPORT_DIR` + id + formato del documento. */
    async openDownload(businessId: string, id: string): Promise<DownloadInfo> {
      const e = await exportsRepo.findById(businessId, id);
      if (!e) throw Errors.notFound('Exportación no encontrada');
      if (e.status === 'expired') throw Errors.gone('La exportación caducó');
      if (e.status !== 'done') throw Errors.conflict('La exportación todavía no está lista');
      if (!e.expiresAt || e.expiresAt.getTime() <= Date.now()) throw Errors.gone('La exportación caducó');
      const path = join(deps.exportDir, `${e._id.toString()}.${e.format}`);
      const st = await stat(path).catch(() => null);
      if (!st?.isFile()) throw Errors.gone('El archivo ya no está disponible');
      const period = await periodsRepo.findById(businessId, e.periodId.toString());
      const periodKey = period?.key ?? 'periodo';
      return {
        stream: createReadStream(path),
        contentType: CONTENT_TYPES[e.format],
        filename: `conciliacion-${periodKey}-${e._id.toString()}.${e.format}`,
        size: st.size,
      };
    },
  };
}
export type ExportsService = ReturnType<typeof createExportsService>;
