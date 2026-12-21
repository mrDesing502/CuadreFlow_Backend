import mongoose, { Schema, model, type Model } from 'mongoose';

/** Estado de los trabajos en modo `inline` (sin BullMQ). El `_id` es el jobId determinista. */
export interface JobRunDoc {
  _id: string;
  queue: string;
  name: string;
  /** Ejecución dueña del registro: una anterior ya cortada no pisa a la que la relanzó. */
  token: string;
  state: 'waiting' | 'active' | 'completed' | 'failed';
  progress?: unknown;
  attemptsMade: number;
  heartbeatAt: Date;
  finishedAt?: Date;
  /** Motivo genérico; el detalle vive en el recurso (import, corrida, export) y en los logs. */
  failedReason?: string;
  updatedAt: Date;
}

const RETENTION_S = 7 * 86_400;

const schema = new Schema<JobRunDoc>(
  {
    _id: { type: String, required: true },
    queue: { type: String, required: true },
    name: { type: String, required: true },
    token: { type: String, required: true },
    state: { type: String, required: true, enum: ['waiting', 'active', 'completed', 'failed'] },
    progress: { type: Schema.Types.Mixed },
    attemptsMade: { type: Number, default: 0 },
    heartbeatAt: { type: Date, required: true },
    finishedAt: Date,
    failedReason: String,
  },
  { collection: 'jobruns', timestamps: true, versionKey: false },
);
schema.index({ updatedAt: 1 }, { expireAfterSeconds: RETENTION_S });

export const JobRunModel = (mongoose.models.JobRun as Model<JobRunDoc> | undefined) ?? model<JobRunDoc>('JobRun', schema);
