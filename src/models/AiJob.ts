/**
 * A persistent AI job whose result is read back by its owner — today,
 * timetable extraction (`kind: 'timetable'`).
 *
 * The BullMQ job in Redis carries only `{ aiJobId }`; this record is the source
 * of truth for state, input, result and error, so a client polling it sees the
 * same thing whichever instance answers, and a job is never lost with a
 * process. States are the shared vocabulary of queues/jobState.ts.
 *
 * Records expire (`expiresAt`, TTL) a few days after they finish — the result
 * is a review-screen draft, not a record of anything; the saved schedule is.
 */
import mongoose, { Document, Schema, Types } from 'mongoose';
import type { JobState } from '../queues/jobState';

export type AiJobKind = 'timetable';

export interface IAiJob extends Document {
  kind: AiJobKind;
  queue: string;
  ownerId: Types.ObjectId;
  state: JobState;
  stage?: string;
  /** Owner-supplied Idempotency-Key, or a hash of the input: a repeat returns this job. */
  idempotencyKey?: string;
  input: {
    storagePath?: string;
    backend?: 'storage' | 'disk';
    mimeType?: string;
    originalName?: string;
    size?: number;
    sha256?: string;
    /** The request's non-file fields (dateHint …). */
    options?: Record<string, unknown>;
    /** Kept for the review screen's compare-to-original panel (tenant path), if any. */
    imageUrl?: string;
  };
  result?: Record<string, unknown>;
  error?: { code: string; message: string; detail?: string; httpStatus?: number };
  attempts: number;
  maxAttempts: number;
  deferrals: number;
  /** Failed for good: also left in BullMQ's failed set (the dead-letter queue). */
  deadLettered?: boolean;
  cancelRequested?: boolean;
  heartbeatAt?: Date;
  startedAt?: Date;
  finishedAt?: Date;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const aiJobSchema = new Schema<IAiJob>(
  {
    kind: { type: String, enum: ['timetable'], required: true },
    queue: { type: String, required: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    state: {
      type: String,
      enum: ['queued', 'running', 'deferred', 'awaiting_input', 'completed', 'failed', 'cancelled'],
      required: true,
      default: 'queued',
    },
    stage: { type: String, maxlength: 60 },
    idempotencyKey: { type: String, maxlength: 200 },
    input: {
      storagePath: { type: String },
      backend: { type: String, enum: ['storage', 'disk'] },
      mimeType: { type: String },
      originalName: { type: String, maxlength: 300 },
      size: { type: Number },
      sha256: { type: String },
      options: { type: Schema.Types.Mixed },
      imageUrl: { type: String },
    },
    result: { type: Schema.Types.Mixed },
    error: {
      code: { type: String },
      message: { type: String, maxlength: 1000 },
      detail: { type: String, maxlength: 1000 },
      httpStatus: { type: Number },
    },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    deferrals: { type: Number, default: 0 },
    deadLettered: { type: Boolean },
    cancelRequested: { type: Boolean },
    heartbeatAt: { type: Date },
    startedAt: { type: Date },
    finishedAt: { type: Date },
    expiresAt: { type: Date },
  },
  { timestamps: true },
);

aiJobSchema.index({ ownerId: 1, kind: 1, createdAt: -1 });
// Recovery sweep: unfinished jobs by age.
aiJobSchema.index({ state: 1, updatedAt: 1 });
// A repeated request (same key, same owner, same kind) returns the first job.
aiJobSchema.index(
  { ownerId: 1, kind: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);
aiJobSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model<IAiJob>('AiJob', aiJobSchema);
