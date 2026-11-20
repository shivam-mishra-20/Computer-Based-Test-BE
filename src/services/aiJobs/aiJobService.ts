/**
 * Persistent AI jobs on an AiJob record — accept, run, read back, cancel,
 * recover. Timetable extraction is the first kind (timetableJobs.ts).
 *
 *   accept    stage the upload (jobFiles.ts), create the record, enqueue
 *             `{ aiJobId }` on BullMQ with a deterministic job id. Answers at
 *             once; the work runs on whichever instance runs AI workers.
 *   run       the worker loads the record, beats a heartbeat, reads the staged
 *             input and runs the kind's runner. Capacity exhaustion DEFERS the
 *             job without spending an attempt; a transient failure retries
 *             (bounded, backoff); anything else — or the last attempt — fails
 *             the record and leaves the BullMQ job in its failed set, the
 *             dead-letter queue.
 *   cancel    a waiting job is removed at once; a running one is flagged and
 *             its result is discarded when the current call returns.
 *   recover   on boot and every few minutes: a record whose BullMQ job was
 *             lost (Redis flushed, enqueue crashed half-way) is re-enqueued
 *             while attempts and input remain, else failed as INTERRUPTED.
 *
 * ── Idempotency ─────────────────────────────────────────────────────────────
 * An `Idempotency-Key` header, or else a hash of the input + options, names the
 * request. The same request again (a double tap, a client retry after a
 * timeout) returns the SAME job — while it is unfinished or, for the derived
 * key, finished within the last 10 minutes. A failed or cancelled job frees
 * its key, so trying again really tries again. A unique partial index makes
 * this hold under a race.
 *
 * ── Tenancy ─────────────────────────────────────────────────────────────────
 * The record is stamped with the request's organization by the tenant plugin,
 * and the BullMQ payload carries it, so the worker runs inside that
 * organization's context (queues/aiQueues.ts). Reads are always by owner.
 */
import { createHash } from 'crypto';
import { Types } from 'mongoose';
import AiJob, { type AiJobKind, type IAiJob } from '../../models/AiJob';
import { AiError } from '../../ai/errors';
import {
  CapacityDeferred,
  aiQueueJobInfo,
  aiQueuesPersistent,
  cancelAiJob,
  enqueueAiJob,
  type AiQueueName,
} from '../../queues/aiQueues';
import { isTerminal, type JobState } from '../../queues/jobState';
import { withoutTenantScope } from '../../core/tenancy/context';
import type { AiFeatureKey } from '../../ai/types';
import type { StorageModule } from '../../core/storage/paths';
import { deleteJobFile, readJobFile, sha256, stageJobFile } from './jobFiles';

const setting = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const perUserLimit = () => setting('AI_JOBS_PER_USER', 3);
const heartbeatMs = () => setting('AI_JOB_HEARTBEAT_MS', 20_000);
const staleMs = () => setting('AI_JOB_STALE_MS', 120_000);
const retentionMs = () => setting('AI_JOB_RETENTION_HOURS', 72) * 3_600_000;
const DERIVED_KEY_WINDOW_MS = 10 * 60_000;

/** Refused before a job existed (too many, or the queue could not take it). */
export class JobRejected extends Error {
  constructor(
    readonly status: number,
    readonly code: 'TOO_MANY_JOBS' | 'QUEUE_UNAVAILABLE' | 'BUSY' | 'RATE_LIMITED',
    message: string,
  ) {
    super(message);
    this.name = 'JobRejected';
  }
}

/** A failure a runner classified. `retryable` failures are retried while attempts remain. */
export class JobFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly opts: { retryable?: boolean; detail?: string; httpStatus?: number } = {},
  ) {
    super(message);
    this.name = 'JobFailure';
  }
}

export interface RunnerContext {
  /** True once the owner asked to cancel (checked against the record). */
  isCancelled(): Promise<boolean>;
  setStage(stage: string): Promise<void>;
}

export interface RunnerOutcome {
  result: Record<string, unknown>;
  /** The staged input is now part of the result (e.g. the compare-to-original image): do not delete it. */
  keepInput?: boolean;
}

export interface JobKindDefinition {
  kind: AiJobKind;
  queue: AiQueueName;
  feature: AiFeatureKey;
  storageModule: StorageModule;
  maxAttempts: number;
  run(record: IAiJob, input: Buffer, ctx: RunnerContext): Promise<RunnerOutcome>;
  /** Map a runner error to a final or retryable failure (CapacityDeferred passes through). */
  classify(err: unknown): JobFailure | CapacityDeferred;
}

const kinds = new Map<AiJobKind, JobKindDefinition>();

export function defineJobKind(def: JobKindDefinition): void {
  kinds.set(def.kind, def);
}

function kindOf(kind: string): JobKindDefinition {
  const def = kinds.get(kind as AiJobKind);
  if (!def) throw new Error(`unknown AI job kind "${kind}"`);
  return def;
}

export const queueJobId = (kind: string, id: unknown) => `${kind}-${String(id)}`;

/** Did the client ask for a background job? `?async=1|true`, or `async` in the form body. */
export function wantsAsync(req: { query?: any; body?: any }): boolean {
  const v = String(req.query?.async ?? req.body?.async ?? '').toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

// ── View ─────────────────────────────────────────────────────────────────────

export interface AiJobView {
  jobId: string;
  kind: AiJobKind;
  jobState: JobState;
  stage?: string;
  attempts: number;
  maxAttempts: number;
  deferrals: number;
  cancelRequested?: boolean;
  createdAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
  /** False when this deployment runs jobs in-process (no Redis): a restart loses them. */
  persistent: boolean;
  error?: { code: string; message: string; httpStatus?: number };
  result?: Record<string, unknown>;
}

export function toView(doc: IAiJob | (IAiJob & Record<string, any>)): AiJobView {
  const state = doc.state as JobState;
  return {
    jobId: String(doc._id),
    kind: doc.kind,
    jobState: state,
    stage: doc.stage,
    attempts: doc.attempts || 0,
    maxAttempts: doc.maxAttempts || 1,
    deferrals: doc.deferrals || 0,
    cancelRequested: doc.cancelRequested || undefined,
    createdAt: doc.createdAt,
    startedAt: doc.startedAt,
    finishedAt: doc.finishedAt,
    persistent: aiQueuesPersistent(),
    error: state === 'failed' || state === 'cancelled' ? (doc.error ? { code: doc.error.code, message: doc.error.message, httpStatus: doc.error.httpStatus } : undefined) : undefined,
    result: state === 'completed' ? doc.result : undefined,
  };
}

// ── Accept ───────────────────────────────────────────────────────────────────

export interface CreateJobInput {
  kind: AiJobKind;
  ownerId: string;
  orgId: string | null;
  buffer: Buffer;
  mimeType: string;
  originalName: string;
  options: Record<string, unknown>;
  idempotencyKey?: string;
}

function idempotencyKeyFor(input: CreateJobInput): { key: string; derived: boolean } {
  if (input.idempotencyKey && input.idempotencyKey.trim()) {
    return { key: `h:${createHash('sha256').update(input.idempotencyKey.trim()).digest('hex').slice(0, 40)}`, derived: false };
  }
  const opts = createHash('sha256').update(JSON.stringify(input.options || {})).digest('hex').slice(0, 16);
  return { key: `d:${sha256(input.buffer).slice(0, 40)}:${opts}`, derived: true };
}

/**
 * Accept a job. Returns null when the input could not be staged (the caller
 * then serves the request synchronously, as it did before jobs existed).
 */
export async function createAiJob(input: CreateJobInput): Promise<{ created: boolean; view: AiJobView } | null> {
  const def = kindOf(input.kind);
  if (!Types.ObjectId.isValid(input.ownerId)) throw new JobRejected(401, 'BUSY', 'Sign in again to continue.');
  const { key, derived } = idempotencyKeyFor(input);

  const existing = await AiJob.findOne({ ownerId: input.ownerId, kind: input.kind, idempotencyKey: key });
  if (existing) {
    const reusable =
      !['failed', 'cancelled'].includes(existing.state) &&
      (!derived || !isTerminal(existing.state as JobState) || Date.now() - existing.createdAt.getTime() < DERIVED_KEY_WINDOW_MS);
    if (reusable) return { created: false, view: toView(existing) };
    // Finished long ago, failed or cancelled: free the key so this is a real retry.
    await AiJob.updateOne({ _id: existing._id }, { $unset: { idempotencyKey: 1 } });
  }

  const unfinished = await AiJob.countDocuments({ ownerId: input.ownerId, kind: input.kind, state: { $in: ['queued', 'running', 'deferred'] } });
  if (unfinished >= perUserLimit()) {
    throw new JobRejected(429, 'TOO_MANY_JOBS', `You already have ${unfinished} of these running. Wait for one to finish, then try again.`);
  }

  let doc: IAiJob;
  try {
    doc = await AiJob.create({
      kind: input.kind,
      queue: def.queue,
      ownerId: new Types.ObjectId(input.ownerId),
      state: 'queued',
      stage: 'queued',
      idempotencyKey: key,
      input: { options: input.options, originalName: input.originalName, mimeType: input.mimeType, size: input.buffer.length },
      maxAttempts: def.maxAttempts,
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      // The same request raced this one in: answer with the job it created.
      const twin = await AiJob.findOne({ ownerId: input.ownerId, kind: input.kind, idempotencyKey: key });
      if (twin) return { created: false, view: toView(twin) };
    }
    throw err;
  }

  let staged;
  try {
    staged = await stageJobFile({
      buffer: input.buffer,
      originalName: input.originalName,
      mimeType: input.mimeType,
      module: def.storageModule,
      jobId: String(doc._id),
      orgId: input.orgId,
    });
  } catch (err) {
    console.warn(`[aiJobs] ${input.kind}: could not stage the upload (${(err as Error).message}); serving synchronously`);
    await AiJob.deleteOne({ _id: doc._id });
    return null;
  }
  doc.input = { ...doc.input, storagePath: staged.storagePath, backend: staged.backend, sha256: staged.sha256 };
  await AiJob.updateOne({ _id: doc._id }, { $set: { 'input.storagePath': staged.storagePath, 'input.backend': staged.backend, 'input.sha256': staged.sha256 } });

  try {
    await enqueueAiJob(
      def.queue,
      { orgId: input.orgId, userId: input.ownerId, feature: def.feature, payload: { aiJobId: String(doc._id), kind: input.kind } },
      { jobId: queueJobId(input.kind, doc._id), attempts: def.maxAttempts, enforceUserCap: true },
    );
  } catch (err) {
    await deleteJobFile(staged, input.orgId);
    if (err instanceof AiError && err.code === 'PROVIDER_UNAVAILABLE') {
      // The queue is unreachable (Redis down): no job — the caller serves the
      // request synchronously, as it did before jobs existed.
      console.warn(`[aiJobs] ${input.kind}: queue unavailable (${err.detail}); serving synchronously`);
      await AiJob.deleteOne({ _id: doc._id });
      return null;
    }
    await AiJob.updateOne(
      { _id: doc._id },
      { $set: { state: 'failed', stage: 'failed', finishedAt: new Date(), expiresAt: new Date(Date.now() + retentionMs()), error: { code: 'QUEUE_UNAVAILABLE', message: 'The job could not be queued.' } }, $unset: { idempotencyKey: 1, 'input.storagePath': 1 } },
    );
    if (err instanceof AiError && err.code === 'RATE_LIMITED') throw new JobRejected(429, 'RATE_LIMITED', err.message);
    throw new JobRejected(503, 'QUEUE_UNAVAILABLE', 'Background processing is unavailable right now. Please try again shortly.');
  }
  return { created: true, view: toView(doc) };
}

// ── Read / cancel ────────────────────────────────────────────────────────────

export async function getAiJob(kind: AiJobKind, jobId: string, ownerId: string): Promise<AiJobView | null> {
  if (!Types.ObjectId.isValid(jobId)) return null;
  const doc = await AiJob.findOne({ _id: jobId, ownerId, kind });
  if (!doc) return null;
  // In-process mode only: a running job whose process died stops beating.
  if (!aiQueuesPersistent() && doc.state === 'running' && Date.now() - new Date(doc.heartbeatAt || doc.updatedAt).getTime() > staleMs()) {
    await finishFailed(doc, { code: 'INTERRUPTED', message: 'The job was interrupted (the server restarted). Please upload again.' }, false);
    return toView((await AiJob.findById(doc._id))!);
  }
  return toView(doc);
}

export async function cancelAiJobRecord(kind: AiJobKind, jobId: string, ownerId: string): Promise<AiJobView | null> {
  if (!Types.ObjectId.isValid(jobId)) return null;
  const doc = await AiJob.findOne({ _id: jobId, ownerId, kind });
  if (!doc) return null;
  if (isTerminal(doc.state as JobState)) return toView(doc);
  const removed = await cancelAiJob(doc.queue as AiQueueName, queueJobId(kind, doc._id)).catch(() => false);
  if (removed || doc.state !== 'running') {
    // Not running anywhere (or never will): cancelled now.
    await finishCancelled(doc);
  } else {
    await AiJob.updateOne({ _id: doc._id, state: 'running' }, { $set: { cancelRequested: true } });
  }
  return toView((await AiJob.findById(doc._id))!);
}

// ── Finishing (every write is conditional on the job being unfinished) ───────

const UNFINISHED = { $in: ['queued', 'running', 'deferred'] };

async function finishFailed(doc: IAiJob, error: { code: string; message: string; detail?: string; httpStatus?: number }, deadLettered: boolean): Promise<boolean> {
  const r = await AiJob.updateOne(
    { _id: doc._id, state: UNFINISHED },
    {
      $set: { state: 'failed', stage: 'failed', error, deadLettered, finishedAt: new Date(), expiresAt: new Date(Date.now() + retentionMs()) },
      $unset: { idempotencyKey: 1 },
    },
  );
  if (r.modifiedCount === 1 && (await deleteJobFile(doc.input as any, (doc as any).orgId ? String((doc as any).orgId) : null))) {
    await AiJob.updateOne({ _id: doc._id }, { $unset: { 'input.storagePath': 1 } });
  }
  return r.modifiedCount === 1;
}

async function finishCancelled(doc: IAiJob): Promise<void> {
  const r = await AiJob.updateOne(
    { _id: doc._id, state: UNFINISHED },
    {
      $set: { state: 'cancelled', stage: 'cancelled', error: { code: 'CANCELLED', message: 'Cancelled.' }, finishedAt: new Date(), expiresAt: new Date(Date.now() + retentionMs()) },
      $unset: { idempotencyKey: 1 },
    },
  );
  if (r.modifiedCount === 1 && (await deleteJobFile(doc.input as any, (doc as any).orgId ? String((doc as any).orgId) : null))) {
    await AiJob.updateOne({ _id: doc._id }, { $unset: { 'input.storagePath': 1 } });
  }
}

// ── Run (the queue processor) ────────────────────────────────────────────────

export async function processAiJob(job: { id: string; data: { payload: Record<string, unknown> }; attemptsMade: number }): Promise<unknown> {
  const id = String(job.data.payload?.aiJobId || '');
  if (!Types.ObjectId.isValid(id)) return { skipped: 'bad id' };
  const doc = await AiJob.findById(id);
  if (!doc) return { skipped: 'record gone' };
  if (isTerminal(doc.state as JobState)) return { skipped: `already ${doc.state}` };
  const def = kindOf(doc.kind);
  if (doc.cancelRequested) {
    await finishCancelled(doc);
    return { cancelled: true };
  }

  const attempt = job.attemptsMade + 1;
  const started = await AiJob.updateOne(
    { _id: doc._id, state: UNFINISHED },
    { $set: { state: 'running', stage: 'running', attempts: attempt, heartbeatAt: new Date(), ...(doc.startedAt ? {} : { startedAt: new Date() }) } },
  );
  if (started.modifiedCount !== 1) return { skipped: 'finished meanwhile' };

  const beat = setInterval(() => {
    void AiJob.updateOne({ _id: doc._id, state: 'running' }, { $set: { heartbeatAt: new Date() } }).catch(() => undefined);
  }, heartbeatMs());
  beat.unref?.();

  const ctx: RunnerContext = {
    isCancelled: async () => !!(await AiJob.findById(doc._id).select('cancelRequested state').lean())?.cancelRequested,
    setStage: async (stage) => {
      await AiJob.updateOne({ _id: doc._id, state: 'running' }, { $set: { stage, heartbeatAt: new Date() } });
    },
  };

  try {
    let input: Buffer;
    try {
      input = await readJobFile(doc.input as any);
    } catch (err) {
      throw new JobFailure('INPUT_LOST', 'The uploaded file is no longer available. Please upload it again.', { detail: (err as Error).message });
    }
    const outcome = await def.run(doc, input, ctx);
    if (await ctx.isCancelled()) {
      await finishCancelled(doc);
      return { cancelled: true };
    }
    const done = await AiJob.updateOne(
      { _id: doc._id, state: 'running' },
      { $set: { state: 'completed', stage: 'completed', result: outcome.result, finishedAt: new Date(), expiresAt: new Date(Date.now() + retentionMs()) }, $unset: { error: 1 } },
    );
    if (done.modifiedCount === 1 && !outcome.keepInput && (await deleteJobFile(doc.input as any, (doc as any).orgId ? String((doc as any).orgId) : null))) {
      await AiJob.updateOne({ _id: doc._id }, { $unset: { 'input.storagePath': 1 } });
    }
    return { completed: done.modifiedCount === 1 };
  } catch (raw) {
    const err = raw instanceof JobFailure || raw instanceof CapacityDeferred ? raw : def.classify(raw);
    if (err instanceof CapacityDeferred) {
      await AiJob.updateOne({ _id: doc._id, state: 'running' }, { $set: { state: 'deferred', stage: 'waiting_for_ai_capacity' }, $inc: { deferrals: 1 } });
      throw err;
    }
    const error = { code: err.code, message: err.message, detail: err.opts.detail?.slice(0, 900), httpStatus: err.opts.httpStatus };
    if (err.opts.retryable && attempt < (doc.maxAttempts || def.maxAttempts)) {
      await AiJob.updateOne({ _id: doc._id, state: 'running' }, { $set: { state: 'queued', stage: 'retrying', error } });
      throw err; // BullMQ retries with backoff
    }
    await finishFailed(doc, error, true);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { UnrecoverableError } = require('bullmq');
    throw new UnrecoverableError(`${err.code}: ${err.message}`); // → BullMQ failed set (dead letter)
  } finally {
    clearInterval(beat);
  }
}

/** BullMQ gave up on a job without the processor finishing its record (stalled too often, crashed). */
export async function onAiJobFinalFailure(job: { data: { payload: Record<string, unknown> } }, err: Error): Promise<void> {
  const id = String(job.data.payload?.aiJobId || '');
  if (!Types.ObjectId.isValid(id)) return;
  const doc = await AiJob.findById(id);
  if (!doc || isTerminal(doc.state as JobState)) return;
  await finishFailed(doc, { code: 'FAILED', message: 'The job could not be completed. Please try again.', detail: String(err?.message || '').slice(0, 900) }, true);
}

// ── Recovery ─────────────────────────────────────────────────────────────────

/**
 * Reconcile unfinished records with the queue. Runs outside any tenant scope
 * (a reviewed bypass: it selects by state and age only) and re-enters each
 * job's organization to re-enqueue it.
 */
export async function recoverAiJobs(now = Date.now()): Promise<{ checked: number; requeued: number; failed: number; filesCleaned: number }> {
  const out = { checked: 0, requeued: 0, failed: 0, filesCleaned: 0 };
  if (!aiQueuesPersistent()) return out;
  return withoutTenantScope('ai-jobs:recover', async () => {
    const stuck = await AiJob.find({ state: UNFINISHED, updatedAt: { $lt: new Date(now - staleMs()) } }).limit(500);
    for (const doc of stuck) {
      out.checked += 1;
      const qid = queueJobId(doc.kind, doc._id);
      let info;
      try {
        info = await aiQueueJobInfo(doc.queue as AiQueueName, qid);
      } catch (err) {
        console.warn('[aiJobs] recovery stopped: the queue cannot be read:', (err as Error).message);
        return out; // never treat "Redis unreadable" as "job lost"
      }
      const orgId = (doc as any).orgId ? String((doc as any).orgId) : null;
      if (info && ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'].includes(info.state)) continue;
      if (!info && doc.input?.storagePath && (doc.attempts || 0) < (doc.maxAttempts || 1)) {
        const def = kinds.get(doc.kind);
        if (def) {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { runWithTenant } = require('../../core/tenancy');
          const enqueue = () =>
            enqueueAiJob(def.queue, { orgId, userId: String(doc.ownerId), feature: def.feature, payload: { aiJobId: String(doc._id), kind: doc.kind } }, { jobId: qid, attempts: Math.max(1, (doc.maxAttempts || 1) - (doc.attempts || 0)) });
          try {
            await (orgId ? runWithTenant({ orgId, userId: String(doc.ownerId), source: 'job' }, enqueue) : enqueue());
            await AiJob.updateOne({ _id: doc._id, state: UNFINISHED }, { $set: { state: 'queued', stage: 'recovered' } });
            out.requeued += 1;
            console.warn(`[aiJobs] recovered ${qid}: its queue entry was missing; re-enqueued`);
            continue;
          } catch (err) {
            console.error(`[aiJobs] could not re-enqueue ${qid}:`, (err as Error).message);
          }
        }
      }
      const failed = await finishFailed(
        doc,
        info?.state === 'failed'
          ? { code: 'FAILED', message: 'The job could not be completed. Please try again.', detail: info.failedReason }
          : { code: 'INTERRUPTED', message: 'The job was interrupted and could not be resumed. Please upload again.' },
        info?.state === 'failed',
      );
      if (failed) out.failed += 1;
    }
    // Staged files a crash left behind on finished jobs.
    const orphans = await AiJob.find({ state: { $in: ['failed', 'cancelled'] }, 'input.storagePath': { $exists: true } }).limit(200);
    for (const doc of orphans) {
      if (await deleteJobFile(doc.input as any, (doc as any).orgId ? String((doc as any).orgId) : null)) {
        await AiJob.updateOne({ _id: doc._id }, { $unset: { 'input.storagePath': 1 } });
        out.filesCleaned += 1;
      }
    }
    if (out.requeued || out.failed || out.filesCleaned) console.log('[aiJobs] recovery:', out);
    return out;
  });
}
