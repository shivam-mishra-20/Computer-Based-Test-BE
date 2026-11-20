/**
 * One vocabulary for the state of every AI job, whatever record holds it.
 *
 * AI work is tracked on five different records, each with its own status
 * words, because each predates the others: AiGeneration (PPT + question
 * paper, BullMQ via pptPipelineQueue), ImportBatch (Smart Import and AI
 * question generation), AiJob (timetable extraction), Attempt answers
 * (grading) and DoubtTutorDraft (tutor hints). Their own fields are unchanged
 * — clients in the field read them — and every job view ALSO carries
 * `jobState`, mapped here, so a client or an operator reads one set of words:
 *
 *   queued          accepted and persisted, waiting for a worker
 *   running         a worker is on it
 *   deferred        waiting for AI capacity (free-tier quota); not an attempt
 *   awaiting_input  the AI part is done and a person must act (approve a PPT
 *                   plan, review a suggested mark or hint)
 *   completed       finished; the result is available
 *   failed          finished without a result (the error says why)
 *   cancelled       stopped at the owner's request
 */
export type JobState = 'queued' | 'running' | 'deferred' | 'awaiting_input' | 'completed' | 'failed' | 'cancelled';

export const TERMINAL_JOB_STATES: readonly JobState[] = ['completed', 'failed', 'cancelled'];

export function isTerminal(state: JobState): boolean {
  return TERMINAL_JOB_STATES.includes(state);
}

/** AiGeneration (PPT, question paper). A user cancel is stored as failed + 'Cancelled by user'. */
export function jobStateOfGeneration(generation: { status?: string; error?: unknown }): JobState {
  if (generation.status === 'failed' && generation.error === 'Cancelled by user') return 'cancelled';
  switch (generation.status) {
    case 'queued':
      return 'queued';
    case 'processing':
      return 'running';
    case 'awaiting_approval':
      return 'awaiting_input';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'failed';
  }
}

/** ImportBatch (Smart Import, AI question generation). */
export function jobStateOfImportBatch(batch: { status?: string; stage?: string; errorCode?: string }): JobState {
  if (batch.status === 'completed') return 'completed';
  if (batch.status === 'failed') return batch.errorCode === 'CANCELLED' ? 'cancelled' : 'failed';
  if (batch.stage === 'queued') return 'queued';
  if (batch.stage === 'deferred') return 'deferred';
  return 'running';
}

/** Attempt.answers[].aiGrading.status and DoubtTutorDraft.status. */
export function jobStateOfReview(status: string | undefined): JobState {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'processing':
      return 'running';
    case 'pending_review':
      return 'awaiting_input';
    case 'approved':
    case 'rejected':
    case 'not_required':
      return 'completed';
    default:
      return 'failed';
  }
}
