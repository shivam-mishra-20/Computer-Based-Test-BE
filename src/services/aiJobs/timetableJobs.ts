/**
 * Timetable extraction as a persistent job (`POST /api/schedule/extract-image?async=1`).
 *
 * The synchronous route held the admin's request open for up to three minutes
 * of vision calls; a proxy timeout, a closed tab or a deploy lost the result.
 * As a job, the photo is staged, the extraction runs on an AI worker, and the
 * review screen polls GET /api/schedule/extract-jobs/:jobId. The result is
 * EXACTLY the synchronous response (same service, scheduleExtractionService).
 *
 * Failure policy:
 *   free AI capacity exhausted, or    → deferred until it returns (no attempt spent)
 *   every route circuit-open
 *   AI provider unavailable           → retried (3 attempts, backoff)
 *   image unreadable / plan / config  → failed at once, with the route's own message
 */
import { deferralFor } from '../../ai/errors';
import { CapacityDeferred } from '../../queues/aiQueues';
import { ScheduleExtractionError, extractScheduleFromImage } from '../schedule/scheduleExtractionService';
import { JobFailure, cancelAiJobRecord, createAiJob, defineJobKind, getAiJob, type AiJobView } from './aiJobService';

export function classifyTimetableFailure(err: unknown): JobFailure | CapacityDeferred {
  const cause = err instanceof ScheduleExtractionError ? err.cause : err;
  const wait = deferralFor(cause);
  if (wait !== null) return new CapacityDeferred(wait);
  if (err instanceof ScheduleExtractionError) {
    return new JobFailure(err.body.code || 'EXTRACTION_FAILED', err.body.error, {
      retryable: err.body.code === 'AI_PROVIDER_UNAVAILABLE',
      httpStatus: err.status,
      detail: cause instanceof Error ? cause.message : undefined,
    });
  }
  return new JobFailure('EXTRACTION_FAILED', 'Failed to process the uploaded schedule image.', {
    retryable: false,
    httpStatus: 500,
    detail: err instanceof Error ? err.message : String(err),
  });
}

defineJobKind({
  kind: 'timetable',
  queue: 'ai-timetable',
  feature: 'timetable',
  storageModule: 'schedule',
  maxAttempts: 3,
  classify: classifyTimetableFailure,
  async run(record, input, ctx) {
    await ctx.setStage('reading_image');
    const orgId = (record as any).orgId ? String((record as any).orgId) : null;
    // The staged photo already sits under the organization, private: it IS the
    // original the review screen compares against, so it is kept, not re-uploaded.
    const keep = orgId && record.input.backend === 'storage' ? record.input.storagePath : undefined;
    const result = await extractScheduleFromImage({
      buffer: input,
      mimeType: record.input.mimeType || 'image/jpeg',
      dateHint: (record.input.options as any)?.dateHint,
      orgId,
      storedImagePath: keep,
    });
    return { result: result as unknown as Record<string, unknown>, keepInput: !!keep };
  },
});

export function startTimetableJob(input: {
  ownerId: string;
  orgId: string | null;
  buffer: Buffer;
  mimeType: string;
  originalName: string;
  dateHint?: unknown;
  idempotencyKey?: string;
}): Promise<{ created: boolean; view: AiJobView } | null> {
  const dateHint = typeof input.dateHint === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.dateHint) ? input.dateHint : undefined;
  return createAiJob({
    kind: 'timetable',
    ownerId: input.ownerId,
    orgId: input.orgId,
    buffer: input.buffer,
    mimeType: input.mimeType,
    originalName: input.originalName || 'schedule.jpg',
    options: dateHint ? { dateHint } : {},
    idempotencyKey: input.idempotencyKey,
  });
}

export const getTimetableJob = (jobId: string, ownerId: string) => getAiJob('timetable', jobId, ownerId);
export const cancelTimetableJob = (jobId: string, ownerId: string) => cancelAiJobRecord('timetable', jobId, ownerId);
