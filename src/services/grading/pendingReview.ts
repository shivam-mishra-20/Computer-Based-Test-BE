/**
 * "Unreviewed marks are never presented as final results."
 *
 * An answer is PENDING when AI grading touched it (it has an aiGrading record
 * in a non-final state) and no teacher has written official marks for it yet.
 * Publishing — per attempt, per exam, or in bulk — is refused while any exist.
 *
 * Answers from before AI grading became asynchronous (no aiGrading record)
 * keep the publish behaviour they always had.
 *
 * Deliberately depends on nothing but the Attempt model, so the evaluation
 * service and the grading service can both import it.
 */
import { Types } from 'mongoose';
import Attempt from '../../models/Attempt';

export const PENDING_AI_STATUSES = ['queued', 'processing', 'pending_review', 'failed', 'rejected'] as const;

const pendingAnswer = {
  $elemMatch: {
    'aiGrading.status': { $in: PENDING_AI_STATUSES as unknown as string[] },
    manualScore: { $not: { $type: 'number' } },
  },
};

export async function countAttemptsPendingAiReview(filter: { examId?: string; attemptId?: string; examIds?: string[] }): Promise<number> {
  const q: Record<string, unknown> = { submittedAt: { $ne: null }, practiceTestId: { $exists: false }, answers: pendingAnswer };
  if (filter.attemptId) q._id = new Types.ObjectId(filter.attemptId);
  if (filter.examId) q.examId = new Types.ObjectId(filter.examId);
  if (filter.examIds) q.examId = { $in: filter.examIds.map((id) => new Types.ObjectId(id)) };
  return Attempt.countDocuments(q);
}

export class PendingAiReviewError extends Error {
  readonly status = 409;
  readonly code = 'AI_REVIEW_PENDING';
  constructor(readonly attempts: number) {
    super(
      attempts === 1
        ? 'This result has written answers whose AI-suggested marks a teacher has not confirmed yet. Review them before publishing.'
        : `${attempts} submissions have written answers whose AI-suggested marks a teacher has not confirmed yet. Review them before publishing.`,
    );
    this.name = 'PendingAiReviewError';
  }
}

export async function assertNoPendingAiReview(filter: { examId?: string; attemptId?: string; examIds?: string[] }): Promise<void> {
  const n = await countAttemptsPendingAiReview(filter);
  if (n > 0) throw new PendingAiReviewError(n);
}
