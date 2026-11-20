/**
 * Document imports as persistent jobs on the `ai-document-import` queue.
 *
 * Two flows share the queue and the ImportBatch record they always had, so the
 * clients' polling endpoints are unchanged:
 *
 *   ai-generate   AI question generation from a PDF/image
 *                 (POST /ai/ai-generate/pdf|image with async=true;
 *                 services/aiGenerationJobs.ts accepts it)
 *   smart-import  Smart Import of a question paper (POST /api/import-paper;
 *                 QuestionImportService.startImport accepts it)
 *
 * The upload is staged (jobFiles.ts) and the BullMQ job carries ids and form
 * fields only. The institute's generation guidance is re-read by the worker,
 * never carried through Redis.
 *
 * Failure policy (ai-generate):
 *   free AI capacity exhausted              → deferred, no attempt spent
 *   OCR/provider transiently unavailable    → retried (3 attempts, backoff)
 *   empty source, last attempt, anything else → record failed (usage refunded),
 *                                            BullMQ job left in the failed set
 * Smart Import marks its own record failed (as it always has); a failure goes
 * straight to the failed set — its pipeline is not safe to re-run mid-way.
 *
 * Liveness is the queue's: a queued record does not beat while it waits, so
 * the heartbeat sweeps skip records with a queueJobId and recoverDocumentImports
 * reconciles them against BullMQ instead.
 */
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { Types } from 'mongoose';
import { ImportBatch } from '../../models/ImportedQuestion';
import { AiError, deferralFor } from '../../ai/errors';
import { currentOrgId, withoutTenantScope } from '../../core/tenancy/context';
import {
  CapacityDeferred,
  aiQueueJobInfo,
  aiQueuesPersistent,
  cancelAiJob,
  enqueueAiJob,
  type AiJobData,
} from '../../queues/aiQueues';
import { deleteJobFile, readJobFile, stageJobFile } from './jobFiles';

const QUEUE = 'ai-document-import' as const;
const ATTEMPTS = 3;
const setting = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const staleMs = () => setting('AI_JOB_STALE_MS', 120_000);
const runDeadlineMs = () => setting('AI_GENERATE_JOB_TIMEOUT_MS', 45 * 60_000);
const heartbeatMs = () => setting('AI_GENERATE_JOB_HEARTBEAT_MS', 20_000);

/** Persistent imports run wherever AI queues run on Redis. AI_PERSISTENT_JOBS=false opts out. */
export function persistentImportsEnabled(): boolean {
  if (String(process.env.AI_PERSISTENT_JOBS ?? 'true').toLowerCase() === 'false') return false;
  return aiQueuesPersistent();
}

const orgOf = (record: any): string | null => (record?.orgId ? String(record.orgId) : null);
const qidFor = (flow: 'ai-generate' | 'smart-import', id: unknown) => `${flow}-${String(id)}`;

async function dropStaged(record: any): Promise<void> {
  if (!record?.stagedInput?.storagePath) return;
  if (await deleteJobFile(record.stagedInput, orgOf(record))) {
    await ImportBatch.updateOne({ _id: record._id }, { $unset: { stagedInput: 1 } }).catch(() => undefined);
  }
}

// ── Accept ───────────────────────────────────────────────────────────────────

/** Stage + enqueue an AI generation job. false = could not (the caller runs it in-process). */
export async function queueGenerationJob(
  record: any,
  input: { source: 'pdf' | 'image'; buffer: Buffer; originalFileName: string; options: Record<string, any>; userId: string },
): Promise<boolean> {
  const orgId = currentOrgId();
  const id = String(record._id);
  const staged = await stageJobFile({
    buffer: input.buffer,
    originalName: input.originalFileName || (input.source === 'pdf' ? 'upload.pdf' : 'upload.jpg'),
    mimeType: input.source === 'pdf' ? 'application/pdf' : 'application/octet-stream',
    module: 'imports',
    jobId: id,
    orgId,
  });
  const queueJobId = qidFor('ai-generate', id);
  await ImportBatch.updateOne({ _id: id }, { $set: { queueJobId, stagedInput: { storagePath: staged.storagePath, backend: staged.backend }, stage: 'queued' } });
  try {
    await enqueueAiJob(QUEUE, generationPayload(record, input.userId, orgId, input.source), { jobId: queueJobId, attempts: ATTEMPTS, enforceUserCap: true });
    return true;
  } catch (error) {
    await deleteJobFile(staged, orgId);
    await ImportBatch.updateOne({ _id: id }, { $unset: { queueJobId: 1, stagedInput: 1 } });
    throw error;
  }
}

function generationPayload(record: any, userId: string, orgId: string | null, source: string): AiJobData {
  return {
    orgId,
    userId,
    feature: 'question_generation',
    payload: { flow: 'ai-generate', batchId: String(record._id), source },
  };
}

/** Stage + enqueue a Smart Import. false = could not (the caller runs it in-process). */
export async function queueSmartImport(input: {
  batch: any;
  filePath: string;
  fileName: string;
  fileType: 'pdf' | 'image';
  uploadedBy: Types.ObjectId;
  options: Record<string, unknown>;
}): Promise<boolean> {
  const orgId = currentOrgId();
  const id = String(input.batch._id);
  const buffer = await fsp.readFile(input.filePath);
  const staged = await stageJobFile({
    buffer,
    originalName: input.fileName,
    mimeType: input.fileType === 'pdf' ? 'application/pdf' : 'application/octet-stream',
    module: 'imports',
    jobId: id,
    orgId,
  });
  const queueJobId = qidFor('smart-import', id);
  await ImportBatch.updateOne({ _id: id }, { $set: { queueJobId, stagedInput: { storagePath: staged.storagePath, backend: staged.backend }, stage: 'queued' } });
  try {
    await enqueueAiJob(
      QUEUE,
      {
        orgId,
        userId: String(input.uploadedBy),
        feature: 'smart_import',
        payload: { flow: 'smart-import', batchId: id, fileType: input.fileType, fileName: input.fileName, options: JSON.parse(JSON.stringify(input.options || {})) },
      },
      { jobId: queueJobId, attempts: 1, enforceUserCap: true },
    );
  } catch (error) {
    await deleteJobFile(staged, orgId);
    await ImportBatch.updateOne({ _id: id }, { $unset: { queueJobId: 1, stagedInput: 1 } });
    throw error;
  }
  // The staged copy is the job's input now; the local temp upload is not needed.
  await fsp.unlink(input.filePath).catch(() => undefined);
  return true;
}

/** The owner discarded the record: stop the queued work and drop its input. */
export async function discardQueuedImport(record: any): Promise<void> {
  if (record?.queueJobId) await cancelAiJob(QUEUE, record.queueJobId).catch(() => false);
  if (record?.stagedInput?.storagePath) await deleteJobFile(record.stagedInput, orgOf(record));
}

// ── Run ──────────────────────────────────────────────────────────────────────

const TRANSIENT = new Set(['PROVIDER_UNAVAILABLE', 'TIMEOUT', 'INVALID_RESPONSE', 'SCHEMA_VALIDATION_FAILED']);

/** The gateway error behind a generator error, if any (generators wrap them). */
function aiErrorIn(err: unknown): AiError | undefined {
  let cur: any = err;
  for (let i = 0; i < 4 && cur; i++) {
    if (cur instanceof AiError) return cur;
    cur = cur.cause;
  }
  return undefined;
}

function unrecoverable(message: string): Error {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { UnrecoverableError } = require('bullmq');
  return new UnrecoverableError(message);
}

export async function processDocumentImportJob(job: { id: string; data: AiJobData; attemptsMade: number }): Promise<unknown> {
  const p = job.data.payload as Record<string, any>;
  if (!Types.ObjectId.isValid(String(p.batchId || ''))) return { skipped: 'bad id' };
  return p.flow === 'smart-import' ? runSmartImport(job, p) : runGeneration(job, p);
}

async function runGeneration(job: { id: string; data: AiJobData; attemptsMade: number }, p: Record<string, any>): Promise<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const gen = require('../aiGenerationJobs');
  const record: any = await ImportBatch.findOne({ _id: p.batchId, kind: 'ai-generate' });
  if (!record) return { skipped: 'discarded' };
  if (record.status !== 'processing') {
    await dropStaged(record);
    return { skipped: `already ${record.status}` };
  }
  const source: 'pdf' | 'image' = p.source === 'image' ? 'image' : 'pdf';

  let buffer: Buffer;
  try {
    buffer = await readJobFile(record.stagedInput);
  } catch (error) {
    await gen.failJob(String(record._id), 'INPUT_LOST', 'The uploaded file is no longer available. Please upload it again.', (error as Error).message);
    throw unrecoverable('INPUT_LOST');
  }

  // Form fields as stored on the record, plus what the record deliberately
  // does not keep: the author, and the institute's guidance, read fresh here.
  const options: Record<string, any> = { ...(record.generationOptions || {}), createdBy: String(record.uploadedBy) };
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    options.guidance = await require('../aiService').getGuidanceText(options.subject, options.topic);
  } catch {
    options.guidance = null;
  }

  const beat = setInterval(() => {
    void ImportBatch.updateOne({ _id: record._id, status: 'processing' }, { $set: { heartbeatAt: new Date() } }).catch(() => undefined);
  }, heartbeatMs());
  beat.unref?.();
  const deadline = setTimeout(() => {
    void gen.failJob(String(record._id), 'TIMED_OUT', 'Generation took too long and was stopped. Try a shorter document or fewer pages.');
  }, runDeadlineMs());
  deadline.unref?.();

  try {
    await gen.executeGeneration(String(record._id), source, buffer, options);
    await dropStaged(record);
    return { completed: true };
  } catch (error) {
    const aiErr = aiErrorIn(error);
    const wait = deferralFor(aiErr);
    if (wait !== null) {
      await ImportBatch.updateOne({ _id: record._id, status: 'processing' }, { $set: { stage: 'deferred' } });
      throw new CapacityDeferred(wait);
    }
    const transient = (aiErr && TRANSIENT.has(aiErr.code)) || (error as any)?.code === 'OCR_UNAVAILABLE';
    if (transient && job.attemptsMade + 1 < ATTEMPTS) {
      await ImportBatch.updateOne({ _id: record._id, status: 'processing' }, { $set: { stage: 'retrying' } });
      throw error; // BullMQ retries with backoff
    }
    const failure = gen.generationFailure(error, source);
    await gen.failJob(String(record._id), failure.code, failure.message, failure.detail);
    await dropStaged(record);
    throw unrecoverable(`${failure.code}: ${failure.message}`);
  } finally {
    clearInterval(beat);
    clearTimeout(deadline);
  }
}

async function runSmartImport(job: { id: string; data: AiJobData; attemptsMade: number }, p: Record<string, any>): Promise<unknown> {
  const record: any = await ImportBatch.findOne({ _id: p.batchId, kind: { $ne: 'ai-generate' } });
  if (!record) return { skipped: 'discarded' };
  if (record.status !== 'processing') {
    await dropStaged(record);
    return { skipped: `already ${record.status}` };
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { QuestionImportService } = require('../questionImportService');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const progress = require('../importProgress');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { startImportHeartbeat } = require('../importBatchLiveness');

  let buffer: Buffer;
  try {
    buffer = await readJobFile(record.stagedInput);
  } catch (error) {
    await ImportBatch.updateOne(
      { _id: record._id, status: 'processing' },
      { $set: { status: 'failed', errorCode: 'INPUT_LOST', errorMessage: 'The uploaded file is no longer available. Please upload it again.', processingCompleted: new Date() } },
    );
    throw unrecoverable('INPUT_LOST');
  }
  // The pipeline reads a path; give it a private temp copy.
  const ext = path.extname(String(p.fileName || '')).toLowerCase() || (p.fileType === 'pdf' ? '.pdf' : '.jpg');
  const tmp = path.join(os.tmpdir(), `smart-import-${String(record._id)}${ext.replace(/[^a-z0-9.]/g, '')}`);
  await fsp.writeFile(tmp, buffer);
  progress.initProgress(record._id);
  const stopHeartbeat = startImportHeartbeat(record._id);
  await ImportBatch.updateOne({ _id: record._id, status: 'processing' }, { $set: { stage: 'reading', heartbeatAt: new Date() } });
  try {
    await QuestionImportService.importQuestionPaper(tmp, String(p.fileName || record.originalFileName), p.fileType === 'pdf' ? 'pdf' : 'image', record.uploadedBy, {
      ...(p.options || {}),
      existingBatch: record,
    });
    return { completed: true };
  } catch (error) {
    // The pipeline has already marked the batch failed and said why.
    progress.failProgress(record._id, error instanceof Error ? error.message : String(error));
    throw unrecoverable(`SMART_IMPORT_FAILED: ${(error as Error)?.message || error}`);
  } finally {
    stopHeartbeat();
    await fsp.unlink(tmp).catch(() => undefined);
    await dropStaged(record);
  }
}

/** BullMQ gave up without the processor finishing the record (stalled too often, crashed). */
export async function onDocumentImportFinalFailure(job: { data: AiJobData }, err: Error): Promise<void> {
  const p = job.data.payload as Record<string, any>;
  if (!Types.ObjectId.isValid(String(p.batchId || ''))) return;
  const record: any = await ImportBatch.findOne({ _id: p.batchId, status: 'processing' });
  if (!record) return;
  if (record.kind === 'ai-generate') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    await require('../aiGenerationJobs').failJob(String(record._id), 'FAILED', 'Question generation could not be completed. Please try again.', String(err?.message || ''));
  } else {
    await ImportBatch.updateOne(
      { _id: record._id, status: 'processing' },
      { $set: { status: 'failed', errorCode: 'FAILED', errorMessage: 'Processing could not be completed. Nothing was saved — please upload the file again.', processingCompleted: new Date() } },
    );
  }
  await dropStaged(record);
}

// ── Recovery ─────────────────────────────────────────────────────────────────

/**
 * Queue-backed imports whose BullMQ job is gone (Redis flushed, enqueue lost
 * half-way) are re-enqueued while their staged input remains; otherwise, or
 * when BullMQ itself failed them, the record is failed as INTERRUPTED.
 * Selects by state and age only, outside any tenant scope (reviewed bypass),
 * and re-enters each record's organization to enqueue.
 */
export async function recoverDocumentImports(now = Date.now()): Promise<{ checked: number; requeued: number; failed: number }> {
  const out = { checked: 0, requeued: 0, failed: 0 };
  if (!persistentImportsEnabled()) return out;
  return withoutTenantScope('ai-document-import:recover', async () => {
    const stuck: any[] = await ImportBatch.find({
      queueJobId: { $exists: true },
      status: 'processing',
      updatedAt: { $lt: new Date(now - staleMs()) },
      $or: [{ heartbeatAt: { $exists: false } }, { heartbeatAt: { $lt: new Date(now - staleMs()) } }],
    }).limit(300);
    for (const record of stuck) {
      out.checked += 1;
      let info;
      try {
        info = await aiQueueJobInfo(QUEUE, record.queueJobId);
      } catch (error) {
        console.warn('[aiJobs] import recovery stopped: the queue cannot be read:', (error as Error).message);
        return out;
      }
      if (info && ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'].includes(info.state)) continue;
      const orgId = orgOf(record);
      const flow: 'ai-generate' | 'smart-import' = record.kind === 'ai-generate' ? 'ai-generate' : 'smart-import';
      if (!info && record.stagedInput?.storagePath && flow === 'ai-generate') {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { runWithTenant } = require('../../core/tenancy');
        const enqueue = () => enqueueAiJob(QUEUE, generationPayload(record, String(record.uploadedBy), orgId, record.fileType === 'image' ? 'image' : 'pdf'), { jobId: record.queueJobId, attempts: ATTEMPTS });
        try {
          await (orgId ? runWithTenant({ orgId, userId: String(record.uploadedBy), source: 'job' }, enqueue) : enqueue());
          await ImportBatch.updateOne({ _id: record._id, status: 'processing' }, { $set: { stage: 'queued', heartbeatAt: new Date() } });
          out.requeued += 1;
          console.warn(`[aiJobs] recovered ${record.queueJobId}: its queue entry was missing; re-enqueued`);
          continue;
        } catch (error) {
          console.error(`[aiJobs] could not re-enqueue ${record.queueJobId}:`, (error as Error).message);
        }
      }
      // Smart Import is not re-run from the middle; lost or failed → reported.
      const message = 'Processing was interrupted and could not be resumed. Nothing was saved — please upload the file again.';
      if (flow === 'ai-generate') {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        await require('../aiGenerationJobs').failJob(String(record._id), info?.state === 'failed' ? 'FAILED' : 'INTERRUPTED', message, info?.failedReason);
      } else {
        await ImportBatch.updateOne(
          { _id: record._id, status: 'processing' },
          { $set: { status: 'failed', errorCode: info?.state === 'failed' ? 'FAILED' : 'INTERRUPTED', errorMessage: message, processingCompleted: new Date() } },
        );
      }
      await dropStaged(record);
      out.failed += 1;
    }
    if (out.requeued || out.failed) console.log('[aiJobs] import recovery:', out);
    return out;
  });
}
