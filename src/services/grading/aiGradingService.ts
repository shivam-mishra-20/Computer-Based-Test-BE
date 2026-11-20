/**
 * Background grading of written answers, with teacher confirmation.
 *
 *   submit ──► prepareWrittenAnswers (in the submit request: blank → 0,
 *              others → 'queued', official marks UNSET) ──► save
 *          └─► enqueueAttemptGrading (after save; never fails the submit)
 *                 plan module + institute policy + monthly allowance
 *                 (one unit per attempt per grading round, idempotent)
 *                 ──► ai-grading queue
 *   worker ──► processGradingJob: suggestion per answer → 'pending_review'
 *              (failures → 'failed' with a reason; NEVER a zero)
 *   teacher ─► decideAnswer: approve / modify / reject → official marks via
 *              setManualScore (recompute, audit, republish rules unchanged)
 *          └─► requestRegrade: a new round, metered again
 *   publish ─► refused while any answer is pending (grading/pendingReview.ts)
 *
 * Practice tests have no reviewing teacher: their suggestion is applied as an
 * AI ESTIMATE (aiGrading.autoApplied, shown to the student as such).
 */
import { Types } from 'mongoose';
import Attempt, { type IAiGrading, type IAnswerItem } from '../../models/Attempt';
import Exam from '../../models/Exam';
import ExamEvaluation from '../../models/ExamEvaluation';
import { runBatch, AiError, isPermanentProviderFailure } from '../../ai';
import { deferralFor } from '../../ai/errors';
import { currentOrgId, tenantScope } from '../../core/tenancy';
import { aiFeatureRefusal } from '../../core/ai/featureGate';
import { attachSubject, PlanLimitReached, refundForSubject, reserveMetered, UsageBusy } from '../../core/subscriptions/usage';

/**
 * Reserve the round's usage, waiting out a busy usage lock.
 *
 * The plan meter serializes reservations per organization (a lock held for a
 * count + a write). A whole class submitting at once queues behind it, and
 * past USAGE_LOCK_WAIT_MS a reservation answers "busy". From a submission —
 * fire-and-forget, nobody waiting — that must not become "AI grading could
 * not be started" on every answer that lost the race (load test 2026-11-17:
 * 34 of 40, then 86 of 90, during bursts). So the background path retries with
 * jittered backoff for up to ~2 minutes; a teacher's regrade retries briefly.
 */
async function reserveWithPatience(input: Parameters<typeof reserveMetered>[0], background: boolean) {
  const tries = background ? 8 : 2;
  for (let i = 0; ; i++) {
    try {
      return await reserveMetered(input);
    } catch (error) {
      if (!(error instanceof UsageBusy) || i + 1 >= tries) throw error;
      await new Promise((r) => setTimeout(r, Math.min(30_000, 1_000 * 2 ** i) * (0.5 + Math.random())));
    }
  }
}
import { CapacityDeferred, enqueueAiJob } from '../../queues/aiQueues';
import { suggestMarks } from './writtenAnswerGrader';
import { isWrittenAnswerType } from './prepare';

const GRADING_CONCURRENCY = Number(process.env.AI_GRADING_CONCURRENCY) || 2;
const TRANSIENT = new Set(['TIMEOUT', 'PROVIDER_UNAVAILABLE', 'INVALID_RESPONSE', 'SCHEMA_VALIDATION_FAILED']);
/** Out of free capacity right now: wait for it, never fail for it. */
/** Waiting fixes it: capacity, or every route circuit-open after an outage. */
const isCapacity = (e: unknown) => deferralFor(e) !== null;
const MAX_JOB_ATTEMPTS = 3;

function httpError(status: number, message: string, code?: string): Error {
  return Object.assign(new Error(message), { status, code });
}

function pushHistory(g: IAiGrading, event: Omit<NonNullable<IAiGrading['history']>[number], 'at'>): void {
  g.history = [...(g.history || []), { at: new Date(), ...event }].slice(-30);
}

// ── Questions and maximum marks for an attempt ──────────────────────────────

export interface AttemptQuestions {
  kind: 'exam' | 'practice';
  qmap: Map<string, any>;
  maxFor: (qid: string) => number;
  subject?: string;
  classLevel?: string;
}

export async function loadAttemptQuestions(attempt: any): Promise<AttemptQuestions> {
  if (attempt.practiceTestId) {
    const PracticeTest = (await import('../../models/PracticeTest')).default;
    const mongoose = await import('mongoose');
    const pt: any = await PracticeTest.findById(attempt.practiceTestId);
    if (!pt) throw httpError(404, 'Practice test not found');
    const collection = mongoose.default.connection.collection(String(pt.classLevel || 'class_11').toLowerCase().replace(/\s+/g, '_'));
    const qids = pt.questionIds.map((id: any) => new mongoose.Types.ObjectId(id));
    // Raw driver: explicitly tenant-scoped, as in attemptService.submitAttempt.
    const docs = await collection.find({ _id: { $in: qids }, ...tenantScope() }).toArray();
    const correct = Number(pt.markingScheme?.correct) || 1;
    return { kind: 'practice', qmap: new Map(docs.map((q: any) => [String(q._id), q])), maxFor: () => correct, classLevel: pt.classLevel };
  }
  const exam: any = await Exam.findById(attempt.examId);
  if (!exam) throw httpError(404, 'Exam not found');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { examScheme, marksForQuestion, loadExamQuestionMap } = require('../examEvaluationService');
  const evaluation: any = await ExamEvaluation.findOne({ examId: exam._id }).select('questionMarks');
  const scheme = examScheme(exam);
  const qmap: Map<string, any> = await loadExamQuestionMap(exam);
  return {
    kind: 'exam',
    qmap,
    maxFor: (qid: string) => Number(marksForQuestion(qid, scheme, evaluation?.questionMarks).correct) || 0,
    subject: exam.subject,
    classLevel: exam.classLevel,
  };
}

function rubricOf(q: any): string | undefined {
  const parts = [q?.correctAnswerText, q?.answer, q?.solution, q?.explanation].filter((p) => typeof p === 'string' && p.trim());
  return parts.length ? parts.join('\n\n').slice(0, 4000) : undefined;
}

// ── Enqueue ─────────────────────────────────────────────────────────────────

async function markRound(attemptId: string, round: number, status: 'failed', code: string, message: string): Promise<void> {
  const attempt = await Attempt.findById(attemptId);
  if (!attempt) return;
  let touched = false;
  for (const ans of attempt.answers) {
    const g = ans.aiGrading;
    if (g && g.round === round && (g.status === 'queued' || g.status === 'processing')) {
      g.status = status;
      g.failureCode = code;
      g.failureMessage = message;
      pushHistory(g, { action: 'failed', note: code });
      touched = true;
    }
  }
  if (touched) {
    attempt.markModified('answers');
    await attempt.save();
  }
}

export interface EnqueueOutcome {
  status: 'queued' | 'refused' | 'duplicate';
  code?: string;
  message?: string;
}

/**
 * Queue grading for one attempt's round. Never throws: a refusal or queue
 * failure is written onto the answers ('failed' + reason) for the teacher.
 */
export async function enqueueAttemptGrading(
  attemptId: string,
  opts: { round?: number; requestedBy?: string; orgId?: string | null } = {},
): Promise<EnqueueOutcome> {
  const round = opts.round ?? 1;
  const orgId = opts.orgId === undefined ? currentOrgId() : opts.orgId;
  try {
    const refusal = await aiFeatureRefusal(orgId, 'grading');
    if (refusal) {
      await markRound(attemptId, round, 'failed', refusal.code, `${refusal.message} Please mark this answer yourself.`);
      return { status: 'refused', ...refusal };
    }

    let reservationId: string | undefined;
    if (orgId) {
      try {
        const reservation = await reserveWithPatience(
          {
            orgId,
            resource: 'aiGenerationsMonthly',
            actor: { id: opts.requestedBy || 'system', role: opts.requestedBy ? 'staff' : 'system' },
            metadata: { feature: 'grading', attemptId, round },
            idempotencyKey: `grade:${attemptId}:r${round}`,
          },
          !opts.requestedBy,
        );
        if (reservation?.deduplicated) return { status: 'duplicate' };
        reservationId = reservation?.id;
      } catch (error) {
        if (error instanceof PlanLimitReached) {
          const message = "Your institute's monthly AI allowance is used up, so this answer was not AI-graded. Please mark it yourself.";
          await markRound(attemptId, round, 'failed', 'SUBSCRIPTION_LIMIT_REACHED', message);
          return { status: 'refused', code: 'SUBSCRIPTION_LIMIT_REACHED', message };
        }
        throw error;
      }
    }
    const subject = { type: 'AttemptGrading', id: `${attemptId}:${round}` };
    if (reservationId) await attachSubject(reservationId, subject);

    try {
      const res = await enqueueAiJob(
        'ai-grading',
        { orgId, userId: opts.requestedBy, feature: 'grading', payload: { attemptId, round } },
        // A submission's grading waits for Redis rather than failing the
        // answers: it is fire-and-forget, and the recovery sweep re-queues a
        // grading whose process restarted while it waited.
        { jobId: `grade-${attemptId}-r${round}`, priority: opts.requestedBy ? 5 : 10, waitForRedis: !opts.requestedBy },
      );
      return { status: res.deduplicated ? 'duplicate' : 'queued' };
    } catch (error) {
      if (reservationId) await refundForSubject(subject.type, subject.id, 'grading could not be queued');
      const message =
        error instanceof AiError && error.code === 'RATE_LIMITED'
          ? error.message
          : 'AI grading could not be started. Please mark this answer yourself, or re-request grading later.';
      await markRound(attemptId, round, 'failed', 'QUEUE_UNAVAILABLE', message);
      return { status: 'refused', code: 'QUEUE_UNAVAILABLE', message };
    }
  } catch (error) {
    console.error(`[ai-grading] enqueue for attempt ${attemptId} failed:`, (error as Error).message);
    await markRound(attemptId, round, 'failed', 'GRADING_UNAVAILABLE', 'AI grading could not be started. Please mark this answer yourself.').catch(
      () => undefined,
    );
    return { status: 'refused', code: 'GRADING_UNAVAILABLE' };
  }
}

// ── Worker ──────────────────────────────────────────────────────────────────

export async function processGradingJob(job: { id: string; data: { payload: Record<string, unknown> }; attemptsMade: number }): Promise<{ graded: number; failed: number }> {
  const attemptId = String(job.data.payload.attemptId);
  const round = Number(job.data.payload.round) || 1;
  const attempt: any = await Attempt.findById(attemptId);
  if (!attempt) return { graded: 0, failed: 0 };
  const questions = await loadAttemptQuestions(attempt);

  const targets = (attempt.answers as IAnswerItem[]).filter(
    (a) => a.aiGrading && a.aiGrading.round === round && (a.aiGrading.status === 'queued' || a.aiGrading.status === 'processing'),
  );
  if (!targets.length) return { graded: 0, failed: 0 };
  for (const a of targets) a.aiGrading!.status = 'processing';
  attempt.markModified('answers');
  await attempt.save();

  const work = targets.map((a) => {
    const qid = String(a.questionId);
    const q = questions.qmap.get(qid);
    return { qid, q, answer: String(a.textAnswer || ''), max: questions.maxFor(qid) };
  });
  const { results, failures } = await runBatch(
    work,
    async (w) => {
      if (!w.q) throw new AiError('INVALID_REQUEST', { message: 'The question for this answer could not be found.' });
      return suggestMarks({
        questionText: String(w.q.text || w.q.questionText || ''),
        studentAnswer: w.answer,
        maximumMarks: w.max,
        rubric: rubricOf(w.q),
        subject: questions.subject || w.q.subject || w.q.tags?.subject,
      });
    },
    { concurrency: GRADING_CONCURRENCY, retries: 0 },
  );

  const transientLeft = failures.some((f) => TRANSIENT.has((f.error as AiError)?.code)) && job.attemptsMade + 1 < MAX_JOB_ATTEMPTS;
  const capacityErrors = failures.map((f) => f.error as AiError).filter((e) => isCapacity(e));

  // Re-read: a teacher may have acted on an answer while the model worked.
  const fresh: any = await Attempt.findById(attemptId);
  if (!fresh) return { graded: 0, failed: 0 };
  let graded = 0;
  let failed = 0;
  work.forEach((w, i) => {
    const ans: IAnswerItem | undefined = fresh.answers.find((a: IAnswerItem) => String(a.questionId) === w.qid);
    const g = ans?.aiGrading;
    if (!ans || !g || g.round !== round || g.status !== 'processing') return;
    const suggestion = results[i];
    if (suggestion) {
      Object.assign(g, {
        suggestedMarks: suggestion.suggestedMarks,
        maximumMarks: suggestion.maximumMarks,
        reasoning: suggestion.reasoning,
        strengths: suggestion.strengths,
        missingConcepts: suggestion.missingConcepts,
        evidence: suggestion.evidence,
        confidence: suggestion.confidence,
        provider: suggestion.provider,
        model: suggestion.model,
        promptVersion: suggestion.promptVersion,
        gradedAt: new Date(),
        failureCode: undefined,
        failureMessage: undefined,
      });
      pushHistory(g, { action: 'suggested', marks: suggestion.suggestedMarks });
      if (questions.kind === 'practice') {
        g.status = 'approved';
        g.autoApplied = true;
        g.finalMarks = suggestion.suggestedMarks;
        ans.scoreAwarded = suggestion.suggestedMarks;
        ans.aiFeedback = suggestion.reasoning;
      } else {
        g.status = 'pending_review';
      }
      graded += 1;
      return;
    }
    const err = failures.find((f) => f.index === i)?.error as AiError | undefined;
    if (err && isCapacity(err)) {
      g.status = 'queued'; // deferred until capacity returns — not a failure
      return;
    }
    if (transientLeft && err && TRANSIENT.has(err.code)) {
      g.status = 'queued'; // BullMQ retries the job with backoff
      return;
    }
    g.status = 'failed';
    g.failureCode = err?.code || 'GRADING_FAILED';
    g.failureMessage = `${err?.message || 'AI grading failed.'} Please mark this answer yourself, or re-request grading.`;
    pushHistory(g, { action: 'failed', note: g.failureCode });
    failed += 1;
  });

  if (questions.kind === 'practice') {
    const total = fresh.answers.reduce((n: number, a: IAnswerItem) => n + (typeof a.scoreAwarded === 'number' ? a.scoreAwarded : 0), 0);
    fresh.totalScore = Math.round(total * 100) / 100;
    fresh.rawTotalScore = fresh.totalScore;
    fresh.percentage = fresh.maxScore > 0 ? Math.max(0, Math.round((fresh.totalScore / fresh.maxScore) * 10000) / 100) : 0;
  }
  fresh.markModified('answers');
  await fresh.save();

  if (graded === 0 && failed > 0 && !transientLeft && !capacityErrors.length) {
    // Nothing came out of this round: it does not count against the plan.
    await refundForSubject('AttemptGrading', `${attemptId}:${round}`, 'grading produced no suggestions');
  }
  if (capacityErrors.length) {
    const wait = Math.min(...capacityErrors.map((e) => e.retryAfterMs ?? 60_000));
    throw new CapacityDeferred(wait, `${capacityErrors.length} answer(s) waiting for free AI capacity`);
  }
  if (transientLeft) {
    throw Object.assign(new Error(`${failures.length} answer(s) hit a temporary AI failure; retrying`), { permanent: false });
  }
  if (failures.length && failures.every((f) => isPermanentProviderFailure(f.error))) {
    console.warn(`[ai-grading] attempt ${attemptId} round ${round}: permanent AI failure (${(failures[0].error as AiError).code})`);
  }
  return { graded, failed };
}

// ── Teacher actions ─────────────────────────────────────────────────────────

export type GradingDecision = 'approve' | 'modify' | 'reject';

export async function decideAnswer(input: {
  attemptId: string;
  questionId: string;
  action: GradingDecision;
  marks?: number | null;
  remarks?: string;
  actorId?: string;
}): Promise<{ answer: IAnswerItem; officialMarks: number | null }> {
  const attempt: any = await Attempt.findById(input.attemptId);
  if (!attempt) throw httpError(404, 'Attempt not found');
  if (!attempt.examId || attempt.practiceTestId) throw httpError(400, 'Only exam attempts are reviewed by teachers.');
  const ans: IAnswerItem | undefined = attempt.answers.find((a: IAnswerItem) => String(a.questionId) === input.questionId);
  const g = ans?.aiGrading;
  if (!ans || !g) throw httpError(404, 'This answer has no AI grading record.');
  if ((g.status === 'queued' || g.status === 'processing') && input.action === 'approve') {
    throw httpError(409, 'AI grading for this answer has not finished yet — enter your own marks, or wait for the suggestion.', 'GRADING_IN_PROGRESS');
  }
  // Entering marks while the AI is still queued simply wins: the worker skips
  // any answer that is no longer 'processing' when its suggestion arrives.

  const questions = await loadAttemptQuestions(attempt);
  const maximum = g.maximumMarks ?? questions.maxFor(input.questionId);
  const remarks = typeof input.remarks === 'string' ? input.remarks.trim().slice(0, 2000) : undefined;
  const actor = input.actorId && Types.ObjectId.isValid(input.actorId) ? new Types.ObjectId(input.actorId) : undefined;

  let finalMarks: number | null;
  if (input.action === 'approve') {
    if (g.status !== 'pending_review' || typeof g.suggestedMarks !== 'number') {
      throw httpError(409, 'There is no AI suggestion to approve for this answer.', 'NO_SUGGESTION');
    }
    finalMarks = g.suggestedMarks;
  } else {
    const raw = input.marks;
    const given = raw === null || raw === undefined || (raw as unknown) === '' ? null : Number(raw);
    if (given !== null && (!Number.isFinite(given) || given < 0 || given > maximum)) {
      throw httpError(400, `Marks must be between 0 and ${maximum}.`, 'MARKS_OUT_OF_RANGE');
    }
    if (input.action === 'modify' && given === null) throw httpError(400, 'Enter the marks to award.', 'MARKS_REQUIRED');
    finalMarks = given === null ? null : Math.round(given * 100) / 100;
  }

  const previous = { status: g.status, finalMarks: g.finalMarks ?? null };
  g.status = input.action === 'reject' ? 'rejected' : 'approved';
  g.finalMarks = finalMarks;
  g.reviewedBy = actor;
  g.reviewedAt = new Date();
  if (remarks !== undefined) g.teacherRemarks = remarks;
  pushHistory(g, {
    action: input.action === 'approve' ? 'approved' : input.action === 'modify' ? 'modified' : 'rejected',
    by: actor,
    marks: finalMarks ?? undefined,
    note: remarks,
  });
  // What the student reads after publish: the teacher's words first.
  ans.aiFeedback = remarks || (g.status === 'approved' ? g.reasoning : undefined);
  attempt.markModified('answers');
  await attempt.save();

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { setManualScore, writeAudit } = require('../examEvaluationService');
  await writeAudit({
    examId: attempt.examId,
    action: 'ai_grading_decision',
    actorId: input.actorId,
    attemptId: attempt._id,
    questionId: input.questionId,
    studentId: attempt.userId,
    field: 'aiGrading',
    oldValue: previous,
    newValue: { action: input.action, finalMarks, suggestedMarks: g.suggestedMarks ?? null },
  });
  // Official marks go through the existing per-question manual mark, so the
  // recompute, rank, audit and republish rules are exactly the review module's.
  if (finalMarks !== null) await setManualScore(input.attemptId, input.questionId, finalMarks, input.actorId);

  const reloaded: any = await Attempt.findById(input.attemptId).lean();
  const out = reloaded.answers.find((a: IAnswerItem) => String(a.questionId) === input.questionId);
  return { answer: out, officialMarks: typeof out?.manualScore === 'number' ? out.manualScore : null };
}

/** Approve every pending suggestion on one attempt. */
export async function approveAllForAttempt(attemptId: string, actorId?: string): Promise<{ approved: number; remaining: number }> {
  const attempt: any = await Attempt.findById(attemptId).lean();
  if (!attempt) throw httpError(404, 'Attempt not found');
  let approved = 0;
  for (const a of attempt.answers as IAnswerItem[]) {
    if (a.aiGrading?.status === 'pending_review' && typeof a.aiGrading.suggestedMarks === 'number') {
      await decideAnswer({ attemptId, questionId: String(a.questionId), action: 'approve', actorId });
      approved += 1;
    }
  }
  const after: any = await Attempt.findById(attemptId).lean();
  const remaining = (after.answers as IAnswerItem[]).filter(
    (a) => a.aiGrading && ['queued', 'processing', 'pending_review', 'failed', 'rejected'].includes(a.aiGrading.status) && typeof a.manualScore !== 'number',
  ).length;
  return { approved, remaining };
}

/**
 * Ask the AI again. Only answers without official marks: a re-grade never
 * silently replaces marks a teacher already confirmed.
 */
export async function requestRegrade(attemptId: string, questionIds: string[] | undefined, actorId?: string): Promise<EnqueueOutcome & { answers: number }> {
  const attempt: any = await Attempt.findById(attemptId);
  if (!attempt) throw httpError(404, 'Attempt not found');
  if (!attempt.examId || attempt.practiceTestId) throw httpError(400, 'Only exam attempts are re-graded by teachers.');
  const eligible = (attempt.answers as IAnswerItem[]).filter((a) => {
    const g = a.aiGrading;
    if (!g || !['pending_review', 'failed', 'rejected'].includes(g.status)) return false;
    if (typeof a.manualScore === 'number') return false;
    if (!String(a.textAnswer || '').trim()) return false;
    return !questionIds?.length || questionIds.includes(String(a.questionId));
  });
  if (!eligible.length) throw httpError(409, 'Nothing to re-grade: answers already marked by a teacher are kept as they are.', 'NOTHING_TO_REGRADE');
  const round = Math.max(...(attempt.answers as IAnswerItem[]).map((a) => a.aiGrading?.round || 1)) + 1;
  const actor = actorId && Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : undefined;
  for (const a of eligible) {
    const g = a.aiGrading!;
    g.status = 'queued';
    g.round = round;
    g.failureCode = undefined;
    g.failureMessage = undefined;
    pushHistory(g, { action: 'regrade_requested', by: actor });
  }
  attempt.markModified('answers');
  await attempt.save();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { writeAudit } = require('../examEvaluationService');
  await writeAudit({
    examId: attempt.examId,
    action: 'ai_regrade_requested',
    actorId,
    attemptId: attempt._id,
    studentId: attempt.userId,
    field: 'aiGrading',
    newValue: { round, answers: eligible.length },
  });
  const outcome = await enqueueAttemptGrading(attemptId, { round, requestedBy: actorId });
  return { ...outcome, answers: eligible.length };
}

// ── Teacher views ───────────────────────────────────────────────────────────

/** Everything the Review screen needs for one attempt's written answers. */
export async function gradingViewForAttempt(attemptId: string) {
  const attempt: any = await Attempt.findById(attemptId).populate('userId', 'name classLevel batch').lean();
  if (!attempt) throw httpError(404, 'Attempt not found');
  if (!attempt.examId || attempt.practiceTestId) throw httpError(400, 'Only exam attempts are reviewed by teachers.');
  const questions = await loadAttemptQuestions(attempt);
  const items = (attempt.answers as IAnswerItem[])
    .filter((a) => {
      const q = questions.qmap.get(String(a.questionId));
      return a.aiGrading || (q && isWrittenAnswerType(q.type));
    })
    .map((a) => {
      const qid = String(a.questionId);
      const q = questions.qmap.get(qid) || {};
      return {
        questionId: qid,
        questionText: String((q as any).text || (q as any).questionText || ''),
        rubric: rubricOf(q) || null,
        maximumMarks: a.aiGrading?.maximumMarks ?? questions.maxFor(qid),
        studentAnswer: a.textAnswer || '',
        officialMarks: typeof a.manualScore === 'number' ? a.manualScore : typeof a.scoreAwarded === 'number' ? a.scoreAwarded : null,
        aiGrading: a.aiGrading || null,
      };
    });
  const counts: Record<string, number> = {};
  for (const it of items) {
    const s = it.aiGrading?.status || 'not_graded';
    counts[s] = (counts[s] || 0) + 1;
  }
  return {
    attempt: { _id: attempt._id, examId: attempt.examId, student: attempt.userId, submittedAt: attempt.submittedAt, resultPublished: !!attempt.resultPublished },
    items,
    counts,
    pendingReview: items.filter(
      (i) => i.aiGrading && ['queued', 'processing', 'pending_review', 'failed', 'rejected'].includes(i.aiGrading.status) && i.officialMarks === null,
    ).length,
  };
}

/** Per-exam grading progress for the review dashboard. */
export async function gradingStatusForExam(examId: string) {
  const rows: any[] = await Attempt.aggregate([
    { $match: { examId: new Types.ObjectId(examId), submittedAt: { $ne: null }, ...tenantScope() } },
    { $unwind: '$answers' },
    { $match: { 'answers.aiGrading.status': { $exists: true } } },
    { $group: { _id: '$answers.aiGrading.status', answers: { $sum: 1 }, attempts: { $addToSet: '$_id' } } },
  ]);
  const byStatus: Record<string, { answers: number; attempts: number }> = {};
  for (const r of rows) byStatus[r._id] = { answers: r.answers, attempts: r.attempts.length };
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { countAttemptsPendingAiReview } = require('./pendingReview');
  return { examId, byStatus, attemptsBlockingPublish: await countAttemptsPendingAiReview({ examId }) };
}
