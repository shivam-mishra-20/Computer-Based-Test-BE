/**
 * The synchronous half of written-answer grading, run inside the student's
 * submit request: decide what needs a model and leave official marks UNSET
 * for everything that does. No I/O, no model call — the submit response never
 * waits for AI, and never fails because AI is unavailable.
 */
import type { IAnswerItem } from '../../models/Attempt';
import { SUBJECTIVE_TYPES, normalizeQuestionType } from '../questionAnswerKey';

export function isWrittenAnswerType(t?: string): boolean {
  return SUBJECTIVE_TYPES.has(normalizeQuestionType(t));
}

/**
 * Mark each written answer for background grading. Returns how many need a
 * model. A blank answer scores 0 on the spot (no model call, nothing to
 * review); every other written answer gets aiGrading.status = 'queued' and
 * NO scoreAwarded — pending, never zero.
 */
export function prepareWrittenAnswers(answers: IAnswerItem[], questionTypeOf: (qid: string) => string | undefined): number {
  let queued = 0;
  const now = new Date();
  for (const ans of answers) {
    if (!isWrittenAnswerType(questionTypeOf(String(ans.questionId)))) continue;
    if (typeof ans.manualScore === 'number') continue; // a teacher already marked it
    const text = String(ans.textAnswer ?? '').trim();
    ans.rubricScore = undefined;
    if (!text) {
      ans.scoreAwarded = 0;
      ans.aiFeedback = 'No answer was submitted.';
      ans.aiGrading = { status: 'not_required', round: 1, finalMarks: 0, history: [{ at: now, action: 'suggested', marks: 0, note: 'blank answer' }] };
      continue;
    }
    ans.scoreAwarded = undefined;
    ans.aiFeedback = undefined;
    ans.aiGrading = { status: 'queued', round: 1, history: [{ at: now, action: 'queued' }] };
    queued += 1;
  }
  return queued;
}
