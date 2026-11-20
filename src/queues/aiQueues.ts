/**
 * AI job queues — persistent (BullMQ on Redis), one per kind of work:
 *
 *   ai-interactive      teacher-triggered single generations (explanations)
 *   ai-grading          written-answer grading after a submission
 *   ai-question-paper   ┐ still served by the PPT pipeline queue
 *   ai-ppt              ┘ (pptPipelineQueue.ts), which predates this module
 *   ai-doubt-tutor      tutor hints for a student's doubt
 *   ai-document-import  Smart Import and AI question generation from an upload
 *                       (the upload is staged in storage; services/aiJobs)
 *   ai-timetable        timetable extraction from a photo (?async=1)
 *   ai-parent-summary   weekly parent summaries
 *
 * ── What every queue gets ───────────────────────────────────────────────────
 *  - Idempotency: callers pass a deterministic jobId (e.g. grade:<attempt>:<round>);
 *    BullMQ refuses a second job with the same id, so a double submit or a
 *    retried request cannot create a duplicate job.
 *  - Fairness: an organization's priority drops with the number of its jobs
 *    already waiting, so one institute's 200-student exam cannot starve
 *    another's single request (OSS BullMQ has no group fairness; this is the
 *    standard approximation).
 *  - Caps: per-organization and per-user limits on WAITING jobs.
 *  - Bounded retries with exponential backoff; permanent AI failures stop at
 *    once (UnrecoverableError). Failed jobs are kept 30 days: the failed set
 *    is the dead-letter queue. The health page counts it; an institute admin
 *    lists and retries their OWN organization's dead letters
 *    (/api/ai-admin/dead-letters). A queue may register `onFinalFailure` to
 *    mark its record failed — it runs once, after the last attempt.
 *  - Tenant + AI context: the processor runs inside runWithTenant(orgId) and
 *    runWithAiContext({ feature, userId, ref }), so every model call is
 *    metered against the right organization.
 *
 * ── Namespacing ─────────────────────────────────────────────────────────────
 * Local development and production share one Redis. Queue names carry
 * AI_QUEUE_NAMESPACE (default "dev" outside production) so a developer's
 * worker never takes a production job. Provider QUOTA counters are deliberately
 * not namespaced — see src/ai/rateLimiter.ts.
 *
 * ── When Redis goes away ────────────────────────────────────────────────────
 * The BullMQ connection retries forever, so a command sent while Redis is down
 * waits until it returns. A request that enqueues must not hang on that:
 * enqueueAiJob refuses at once (PROVIDER_UNAVAILABLE) when the queue
 * connection is not ready, and gives up after AI_ENQUEUE_TIMEOUT_MS (5 s)
 * otherwise; callers fall back (timetable → synchronous, document import →
 * in-process) or tell the user. Fire-and-forget callers that would rather wait
 * for Redis to come back — grading after a submission — pass `waitForRedis`.
 *
 * ── Without Redis ───────────────────────────────────────────────────────────
 * AI_QUEUE_ENABLED=false or REDIS_ENABLED=false runs jobs in-process
 * (fire-and-forget, NOT persistent: a restart loses queued work). Grading jobs
 * left 'queued' by a restart are swept and re-enqueued by their owners.
 */
import type { Job, Queue, Worker } from 'bullmq';
import { isPermanentProviderFailure, raiseAlert, runWithAiContext, type AiFeatureKey } from '../ai';
import { AiError, deferralFor } from '../ai/errors';
import { runWithTenant } from '../core/tenancy';

/**
 * Thrown by a processor when the work could not run because AI CAPACITY is
 * exhausted (internal rate limit, provider 429, daily free quota) — not
 * because anything is wrong. The job is moved back to "delayed" until
 * `retryAfterMs` and does NOT spend one of its attempts: under a 200-student
 * exam the free tier serves a few gradings a minute, and spending attempts
 * on waiting turned most of an exam's gradings into failures (load test,
 * 2026-11-02: 188/200 jobs failed in 79 s before this existed).
 */
export class CapacityDeferred extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number, message = 'AI capacity exhausted; deferred') {
    super(message);
    this.name = 'CapacityDeferred';
    this.retryAfterMs = Math.max(5_000, Math.min(retryAfterMs, 26 * 3600_000));
  }
}

/** Deferrals per job before it is failed for good (≈ two days of hourly retries). */
const MAX_DEFERRALS = 60;

export type AiQueueName =
  | 'ai-interactive'
  | 'ai-grading'
  | 'ai-question-paper'
  | 'ai-ppt'
  | 'ai-doubt-tutor'
  | 'ai-document-import'
  | 'ai-timetable'
  | 'ai-parent-summary';

export interface AiJobData {
  orgId?: string | null;
  userId?: string;
  feature: AiFeatureKey;
  payload: Record<string, unknown>;
}

const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';
const NAMESPACE = (process.env.AI_QUEUE_NAMESPACE ?? (isProd ? '' : 'dev')).replace(/[^a-zA-Z0-9_-]/g, '');

export function aiQueueName(name: AiQueueName): string {
  return NAMESPACE ? `${NAMESPACE}-${name}` : name;
}

function queueEnabled(): boolean {
  if (String(process.env.AI_QUEUE_ENABLED ?? 'true').toLowerCase() === 'false') return false;
  return String(process.env.REDIS_ENABLED ?? 'true').toLowerCase() !== 'false';
}

const MAX_WAITING_PER_ORG = Number(process.env.AI_QUEUE_MAX_PER_ORG) || 2000;
const MAX_WAITING_PER_USER = Number(process.env.AI_QUEUE_MAX_PER_USER) || 25;

/** Worker concurrency per queue. The provider limiter is the real throughput bound. */
const CONCURRENCY: Record<AiQueueName, number> = {
  'ai-interactive': 2,
  'ai-grading': 2,
  'ai-question-paper': 1,
  'ai-ppt': 1,
  'ai-doubt-tutor': 2,
  'ai-document-import': Number(process.env.AI_DOCUMENT_IMPORT_CONCURRENCY) || 2,
  'ai-timetable': Number(process.env.AI_TIMETABLE_CONCURRENCY) || 2,
  'ai-parent-summary': 1,
};

const queues = new Map<AiQueueName, Queue<AiJobData>>();
const workers = new Map<AiQueueName, Worker<AiJobData>>();
const inlineProcessors = new Map<AiQueueName, (job: { id: string; data: AiJobData; attemptsMade: number }) => Promise<unknown>>();
/** Called once when a job has failed for good (last attempt, or unrecoverable). */
export type FinalFailureHook = (job: { id: string; data: AiJobData; attemptsMade: number }, err: Error) => Promise<void>;
const finalFailureHooks = new Map<AiQueueName, FinalFailureHook>();

function connection() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('./pptPipelineQueue').bullmqConnection;
}

/** The shared BullMQ connection's state ('ready' when commands go through now). */
export function aiQueueConnectionStatus(): string {
  try {
    return String(connection()?.status ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

function queueUnavailable(detail: string): AiError {
  return new AiError('PROVIDER_UNAVAILABLE', { message: 'Background processing is unavailable right now. Please try again shortly.', detail });
}

const ENQUEUE_TIMEOUT_MS = () => Number(process.env.AI_ENQUEUE_TIMEOUT_MS) || 5_000;

function bounded<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    work,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(queueUnavailable(`${what} timed out after ${ENQUEUE_TIMEOUT_MS()} ms`)), ENQUEUE_TIMEOUT_MS());
    }),
  ]).finally(() => clearTimeout(timer));
}

function assertQueueReachable(what: string): void {
  const status = aiQueueConnectionStatus();
  if (status !== 'ready') throw queueUnavailable(`${what}: queue connection is ${status}`);
}

function getQueue(name: AiQueueName): Queue<AiJobData> {
  let q = queues.get(name);
  if (!q) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Queue: BullQueue } = require('bullmq');
    q = new BullQueue(aiQueueName(name), {
      connection: connection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: { age: 3 * 24 * 3600, count: 5000 },
        removeOnFail: { age: 30 * 24 * 3600 }, // the dead-letter set
      },
    }) as Queue<AiJobData>;
    queues.set(name, q);
  }
  return q;
}

// ── Fairness counters (waiting jobs per org / per user) ─────────────────────

function fairKey(name: AiQueueName, kind: 'org' | 'user', id: string) {
  return `aiq-fair:${aiQueueName(name)}:${kind}:${id}`;
}

async function redis(): Promise<any | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const r = require('../config/redis');
    return r.isRedisEnabled ? r.redisClient : null;
  } catch {
    return null;
  }
}

async function bumpFair(name: AiQueueName, data: AiJobData, by: 1 | -1): Promise<{ org: number; user: number }> {
  const client = await redis();
  if (!client) return { org: 0, user: 0 };
  try {
    const orgKey = fairKey(name, 'org', data.orgId || 'none');
    const userKey = fairKey(name, 'user', data.userId || 'none');
    const [org, user] = await Promise.all([client.incrby(orgKey, by), client.incrby(userKey, by)]);
    if (by > 0) await Promise.all([client.expire(orgKey, 2 * 86400), client.expire(userKey, 2 * 86400)]);
    if (org < 0) await client.set(orgKey, 0);
    if (user < 0) await client.set(userKey, 0);
    return { org: Math.max(0, Number(org)), user: Math.max(0, Number(user)) };
  } catch {
    return { org: 0, user: 0 };
  }
}

// ── In-process fallback ─────────────────────────────────────────────────────

const inlineRunning = new Set<string>();
const INLINE_ATTEMPTS = 3;

/** BullMQ's retry policy, in-process: same attempts, exponential backoff, stop on unrecoverable. */
async function runInline(name: AiQueueName, processor: AiProcessor, jobId: string, data: AiJobData, attempts = INLINE_ATTEMPTS): Promise<void> {
  let deferrals = 0;
  for (let attemptsMade = 0; attemptsMade < attempts; attemptsMade++) {
    try {
      await processor({ id: jobId, data, attemptsMade });
      return;
    } catch (err) {
      if (err instanceof CapacityDeferred && deferrals < MAX_DEFERRALS) {
        deferrals += 1;
        attemptsMade -= 1; // waiting for capacity is not an attempt
        await new Promise((r) => setTimeout(r, Math.min(err.retryAfterMs, Number(process.env.AI_INLINE_MAX_DEFER_MS || 3_600_000))));
        continue;
      }
      const unrecoverable = (err as Error)?.name === 'UnrecoverableError';
      console.error(`[aiQueue:${name}] inline job ${jobId} attempt ${attemptsMade + 1} failed:`, (err as Error)?.message);
      if (unrecoverable || attemptsMade + 1 >= attempts) {
        await finalFailureHooks.get(name)?.({ id: jobId, data, attemptsMade: attemptsMade + 1 }, err as Error).catch((hookErr) =>
          console.error(`[aiQueue:${name}] final-failure hook for ${jobId} failed:`, (hookErr as Error)?.message),
        );
        return;
      }
      await new Promise((r) => setTimeout(r, Number(process.env.AI_INLINE_BACKOFF_MS || 10_000) * 2 ** attemptsMade));
    }
  }
}

// ── Enqueue ─────────────────────────────────────────────────────────────────

export interface EnqueueResult {
  jobId: string;
  /** True when a job with this id already existed (idempotent repeat). */
  deduplicated: boolean;
  /** False when the job ran in-process because no queue is available. */
  persistent: boolean;
}

export async function enqueueAiJob(
  name: AiQueueName,
  data: AiJobData,
  opts: { jobId: string; delayMs?: number; priority?: number; enforceUserCap?: boolean; attempts?: number; waitForRedis?: boolean },
): Promise<EnqueueResult> {
  if (!queueEnabled()) {
    const processor = inlineProcessors.get(name);
    if (!processor) throw new AiError('PROVIDER_UNAVAILABLE', { detail: `no in-process processor for ${name}` });
    if (inlineRunning.has(opts.jobId)) return { jobId: opts.jobId, deduplicated: true, persistent: false };
    inlineRunning.add(opts.jobId);
    setTimeout(() => {
      runInline(name, processor, opts.jobId, data, opts.attempts).finally(() => inlineRunning.delete(opts.jobId));
    }, opts.delayMs || 0);
    return { jobId: opts.jobId, deduplicated: false, persistent: false };
  }

  const queue = getQueue(name);
  const guard = <T>(work: Promise<T>, what: string) => (opts.waitForRedis ? work : bounded(work, what));
  if (!opts.waitForRedis) assertQueueReachable(`enqueue ${name}`);
  const existing = await guard(queue.getJob(opts.jobId), 'getJob');
  if (existing) {
    const state = await guard(existing.getState(), 'getState');
    if (state !== 'completed' && state !== 'failed') return { jobId: opts.jobId, deduplicated: true, persistent: true };
    // A finished job with the same id: remove it so a deliberate re-run can be queued.
    await existing.remove().catch(() => undefined);
  }

  const counts = await bumpFair(name, data, 1);
  if (counts.org > MAX_WAITING_PER_ORG || (opts.enforceUserCap && counts.user > MAX_WAITING_PER_USER)) {
    await bumpFair(name, data, -1);
    throw new AiError('RATE_LIMITED', {
      message:
        counts.org > MAX_WAITING_PER_ORG
          ? 'Your institute already has a large number of AI requests waiting. Please try again once some finish.'
          : 'You already have several AI requests waiting. Please wait for them to finish.',
    });
  }
  // Lower number = served first. Each job an org already has waiting pushes
  // its next one back, which interleaves organizations.
  const priority = Math.min(2_000_000, (opts.priority ?? 1) + counts.org);
  try {
    // A timed-out add may still land when Redis returns; the job id is
    // deterministic and every processor re-checks its record, so it can
    // never run twice or overwrite a newer outcome.
    await guard(queue.add(name, data, { jobId: opts.jobId, priority, delay: opts.delayMs, ...(opts.attempts ? { attempts: opts.attempts } : {}) }), 'add');
  } catch (error) {
    await bumpFair(name, data, -1);
    throw error;
  }
  return { jobId: opts.jobId, deduplicated: false, persistent: true };
}

/** Are jobs persistent (BullMQ) in this process, or in-process only? */
export function aiQueuesPersistent(): boolean {
  return queueEnabled();
}

// ── Workers ─────────────────────────────────────────────────────────────────

export type AiProcessor = (job: { id: string; data: AiJobData; attemptsMade: number }) => Promise<unknown>;

/**
 * Register the processor for a queue. Always records the in-process fallback;
 * starts a BullMQ worker only when queues are enabled and this process runs
 * workers (startAiWorkers).
 */
export function defineAiProcessor(name: AiQueueName, processor: AiProcessor, hooks: { onFinalFailure?: FinalFailureHook } = {}): void {
  if (hooks.onFinalFailure) finalFailureHooks.set(name, hooks.onFinalFailure);
  const wrapped: AiProcessor = async (job) => {
    const { orgId, userId, feature } = job.data;
    const run = () => runWithAiContext({ feature, userId, ref: `${name}:${job.id}` }, () => processor(job));
    try {
      return await (orgId ? runWithTenant({ orgId, userId, source: 'job' }, run) : run());
    } catch (err) {
      if (err instanceof CapacityDeferred) throw err;
      // Any processor's capacity / all-circuits-open failure waits, generically.
      const wait = deferralFor(err);
      if (wait !== null) throw new CapacityDeferred(wait, `deferred: ${(err as AiError).code}`);
      if (isPermanentProviderFailure(err) || (err as any)?.permanent) {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { UnrecoverableError } = require('bullmq');
        throw new UnrecoverableError((err as Error).message);
      }
      throw err;
    }
  };
  inlineProcessors.set(name, wrapped);
}

const failureWindow = new Map<AiQueueName, number[]>();

export function startAiWorkers(): void {
  if (!queueEnabled()) {
    console.log('ℹ️ [aiQueue] queues disabled (AI_QUEUE_ENABLED/REDIS_ENABLED=false): AI jobs run in-process and are not persistent');
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Worker: BullWorker } = require('bullmq');
  for (const [name, processor] of inlineProcessors) {
    if (workers.has(name)) continue;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DelayedError } = require('bullmq');
    const worker: Worker<AiJobData> = new BullWorker(
      aiQueueName(name),
      async (job: Job<AiJobData>, token?: string) => {
        try {
          return await processor({ id: String(job.id), data: job.data, attemptsMade: job.attemptsMade });
        } catch (err) {
          const deferrals = Number((job.data as any).__deferrals || 0);
          if (err instanceof CapacityDeferred && deferrals < MAX_DEFERRALS && token) {
            await job.updateData({ ...job.data, __deferrals: deferrals + 1 } as AiJobData);
            await job.moveToDelayed(Date.now() + err.retryAfterMs, token);
            throw new DelayedError();
          }
          throw err;
        }
      },
      { connection: connection(), concurrency: CONCURRENCY[name], stalledInterval: 60_000, maxStalledCount: 2 },
    );
    worker.on('completed', (job) => {
      void bumpFair(name, job.data, -1);
    });
    worker.on('failed', (job, err) => {
      if (!job) return;
      const final = job.attemptsMade >= (job.opts.attempts ?? 1) || err?.name === 'UnrecoverableError';
      if (!final) return;
      void bumpFair(name, job.data, -1);
      const hook = finalFailureHooks.get(name);
      if (hook) {
        const { orgId, userId } = job.data;
        const runHook = () => hook({ id: String(job.id), data: job.data, attemptsMade: job.attemptsMade }, err);
        (orgId ? runWithTenant({ orgId, userId, source: 'job' }, runHook) : runHook()).catch((hookErr: unknown) =>
          console.error(`[aiQueue:${name}] final-failure hook for ${job.id} failed:`, (hookErr as Error)?.message),
        );
      }
      const now = Date.now();
      const recent = (failureWindow.get(name) || []).filter((t) => now - t < 30 * 60_000);
      recent.push(now);
      failureWindow.set(name, recent);
      if (recent.length >= 5) {
        raiseAlert(name === 'ai-grading' ? 'grading_failures' : 'provider_outage', `${recent.length} ${name} jobs failed in 30 minutes (latest: ${err?.message})`, name);
      }
    });
    worker.on('stalled', (jobId) => raiseAlert('stalled_jobs', `job ${jobId} stalled (worker crashed or blocked)`, name));
    worker.on('error', (err) => console.error(`[aiQueue:${name}] worker error:`, err?.message));
    workers.set(name, worker);
    console.log(`✅ [aiQueue] worker on "${aiQueueName(name)}" (concurrency=${CONCURRENCY[name]})`);
  }
}

export async function stopAiWorkers(): Promise<void> {
  await Promise.all([...workers.values()].map((w) => w.close().catch(() => undefined)));
  workers.clear();
}

/** Counts for the health page: waiting / active / delayed / failed (dead-letter). */
export async function aiQueueStats(): Promise<Record<string, Record<string, number> | { error: string }>> {
  const out: Record<string, any> = {};
  if (!queueEnabled()) return { inline: { note: 'queues disabled — jobs run in-process' } as any };
  for (const name of inlineProcessors.keys()) {
    try {
      out[aiQueueName(name)] = await getQueue(name).getJobCounts('waiting', 'active', 'delayed', 'failed', 'prioritized', 'completed');
    } catch (err) {
      out[aiQueueName(name)] = { error: (err as Error).message };
    }
  }
  return out;
}

/** Remove a waiting job (cancellation). Active jobs finish their current step. */
export async function cancelAiJob(name: AiQueueName, jobId: string): Promise<boolean> {
  if (!queueEnabled() || aiQueueConnectionStatus() !== 'ready') return false;
  const job = await bounded(getQueue(name).getJob(jobId), 'getJob');
  if (!job) return false;
  const state = await job.getState();
  if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
    await job.remove();
    void bumpFair(name, job.data, -1);
    return true;
  }
  return false;
}

export interface QueueJobInfo {
  state: string;
  attemptsMade: number;
  failedReason?: string;
}

/**
 * What BullMQ knows about one job — null when it holds no such job (never
 * queued, removed, or lost with Redis). The recovery sweep compares this with
 * the job's record. Throws when Redis cannot be read: "unknown" must never be
 * mistaken for "lost".
 */
export async function aiQueueJobInfo(name: AiQueueName, jobId: string): Promise<QueueJobInfo | null> {
  if (!queueEnabled()) return null;
  assertQueueReachable(`read ${name}`);
  const job = await bounded(getQueue(name).getJob(jobId), 'getJob');
  if (!job) return null;
  return { state: await job.getState(), attemptsMade: job.attemptsMade, failedReason: job.failedReason };
}

export interface DeadLetter {
  queue: string;
  jobId: string;
  feature: string;
  orgId: string | null;
  userId?: string;
  attemptsMade: number;
  failedReason?: string;
  failedAt?: string;
  ref?: Record<string, unknown>;
}

/** Jobs that failed for good, newest first. Payload is reduced to its references. */
export async function listDeadLetters(name: AiQueueName, filter: (d: AiJobData) => boolean, limit = 50): Promise<DeadLetter[]> {
  if (!queueEnabled()) return [];
  assertQueueReachable(`read ${name}`);
  const failed = await bounded(getQueue(name).getFailed(0, 499), 'getFailed');
  const out: DeadLetter[] = [];
  for (const job of failed) {
    if (!job?.data || !filter(job.data)) continue;
    const p = (job.data.payload || {}) as Record<string, unknown>;
    out.push({
      queue: name,
      jobId: String(job.id),
      feature: job.data.feature,
      orgId: job.data.orgId || null,
      userId: job.data.userId,
      attemptsMade: job.attemptsMade,
      failedReason: String(job.failedReason || '').slice(0, 300),
      failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : undefined,
      // Only ids — never student text or file contents.
      ref: Object.fromEntries(Object.entries(p).filter(([k]) => /Id$|^kind$|^flow$/.test(k))),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Put a dead letter back in the queue (its attempts start again). */
export async function retryDeadLetter(name: AiQueueName, jobId: string, allowed: (d: AiJobData) => boolean): Promise<'retried' | 'not_found' | 'not_failed'> {
  if (!queueEnabled()) return 'not_found';
  const job = await getQueue(name).getJob(jobId);
  if (!job || !allowed(job.data)) return 'not_found';
  if ((await job.getState()) !== 'failed') return 'not_failed';
  await job.retry('failed');
  void bumpFair(name, job.data, 1);
  return 'retried';
}
