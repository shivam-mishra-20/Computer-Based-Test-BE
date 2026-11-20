/**
 * Which function processes each AI queue. Registered at boot in EVERY server
 * process (so the in-process fallback works when queues are off); BullMQ
 * workers are started only where startAiWorkers() runs (the cluster leader).
 *
 * Processors are required lazily so this file is safe to import before the
 * tenancy plugin has compiled the models.
 */
import { defineAiProcessor } from '../queues/aiQueues';

let registered = false;

export function registerAiProcessors(): void {
  if (registered) return;
  registered = true;
  defineAiProcessor('ai-grading', (job) =>
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('../services/grading/aiGradingService').processGradingJob(job),
  );
  defineAiProcessor('ai-doubt-tutor', (job) =>
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('../services/doubtTutor/doubtTutorService').processTutorJob(job),
  );
  defineAiProcessor('ai-interactive', (job) => {
    const kind = String(job.data.payload?.kind || '');
    /* eslint-disable @typescript-eslint/no-var-requires */
    if (kind === 'explanation') return require('../services/explanations/explanationService').processExplanationJob(job);
    if (kind === 'classify') return require('../services/insights/marksInsightService').processClassificationJob(job);
    /* eslint-enable @typescript-eslint/no-var-requires */
    return Promise.resolve({ skipped: `unknown kind "${kind}"` });
  });
  /* eslint-disable @typescript-eslint/no-var-requires */
  defineAiProcessor(
    'ai-timetable',
    (job) => {
      require('../services/aiJobs/timetableJobs'); // registers the job kind
      return require('../services/aiJobs/aiJobService').processAiJob(job);
    },
    { onFinalFailure: (job, err) => require('../services/aiJobs/aiJobService').onAiJobFinalFailure(job, err) },
  );
  defineAiProcessor('ai-document-import', (job) => require('../services/aiJobs/documentImportJobs').processDocumentImportJob(job), {
    onFinalFailure: (job, err) => require('../services/aiJobs/documentImportJobs').onDocumentImportFinalFailure(job, err),
  });
  /* eslint-enable @typescript-eslint/no-var-requires */
}

let recoveryTimer: NodeJS.Timeout | null = null;

/**
 * Reconcile persistent AI job records with the queue: at boot (after a short
 * delay, so workers have picked up what they hold) and every
 * AI_JOB_RECOVERY_MS (5 min). Runs where the AI workers run.
 */
export function startAiJobRecovery(): void {
  if (recoveryTimer) return;
  const run = () => {
    /* eslint-disable @typescript-eslint/no-var-requires */
    require('../services/aiJobs/timetableJobs');
    Promise.all([
      require('../services/aiJobs/aiJobService').recoverAiJobs(),
      require('../services/aiJobs/documentImportJobs').recoverDocumentImports(),
      require('../services/aiJobs/gradingRecovery').recoverQueuedGradings(),
    ]).catch((err: Error) => console.error('[aiJobs] recovery failed:', err?.message));
    /* eslint-enable @typescript-eslint/no-var-requires */
  };
  setTimeout(run, Number(process.env.AI_JOB_RECOVERY_DELAY_MS) || 30_000).unref?.();
  recoveryTimer = setInterval(run, Number(process.env.AI_JOB_RECOVERY_MS) || 5 * 60_000);
  recoveryTimer.unref?.();
}

export function stopAiJobRecovery(): void {
  if (recoveryTimer) clearInterval(recoveryTimer);
  recoveryTimer = null;
}
