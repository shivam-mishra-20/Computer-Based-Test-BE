/**
 * Teacher review of AI-suggested marks — /api/ai-grading.
 *
 *   GET  /attempts/:attemptId                         written answers + AI suggestions
 *   POST /attempts/:attemptId/answers/:questionId/decision   { action, marks?, remarks? }
 *   POST /attempts/:attemptId/approve-all             approve every pending suggestion
 *   POST /attempts/:attemptId/regrade                 { questionIds? } — asks the AI again
 *   GET  /exams/:examId/status                        progress + what blocks publishing
 *
 * Same access model as the Teacher Review module: `attempts.grade`, and a
 * teacher only for tests they created (admins: any). Reviewing needs no AI
 * entitlement (an institute that downgrades can still finish its marking);
 * re-grading calls the model, so it needs the `ai` plan module + the grading
 * feature, and is metered.
 */
import { Router, type Request, type Response } from 'express';
import Exam from '../../models/Exam';
import Attempt from '../../models/Attempt';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { requireAiFeature } from '../../core/ai/featureGate';
import {
  approveAllForAttempt,
  decideAnswer,
  gradingStatusForExam,
  gradingViewForAttempt,
  requestRegrade,
} from '../../services/grading/aiGradingService';

const router = Router();
router.use(authMiddleware, requireStaffPermission('attempts.grade'));

const actorOf = (req: Request) => (req as any).user?.id as string | undefined;
const isAdmin = (req: Request) => (req as any).user?.role === 'admin';

function fail(res: Response, err: any, fallback: string) {
  const status = Number(err?.status) || (err?.name === 'CastError' ? 404 : 400);
  res.status(status).json({ success: false, message: err?.message || fallback, code: err?.code });
}

async function ensureExamOwnership(req: Request, examId: string): Promise<void> {
  if (isAdmin(req)) return;
  const exam = await Exam.findById(examId).select('createdBy');
  if (!exam) throw Object.assign(new Error('Test not found'), { status: 404 });
  if (exam.createdBy?.toString() !== actorOf(req)) throw Object.assign(new Error('You do not have access to this test'), { status: 403 });
}

async function ensureAttemptOwnership(req: Request, attemptId: string): Promise<void> {
  const attempt = await Attempt.findById(attemptId).select('examId');
  if (!attempt || !attempt.examId) throw Object.assign(new Error('Exam attempt not found'), { status: 404 });
  await ensureExamOwnership(req, String(attempt.examId));
}

router.get('/attempts/:attemptId', async (req, res) => {
  try {
    await ensureAttemptOwnership(req, req.params.attemptId);
    res.json({ success: true, ...(await gradingViewForAttempt(req.params.attemptId)) });
  } catch (err) {
    fail(res, err, 'Failed to load grading');
  }
});

router.post('/attempts/:attemptId/answers/:questionId/decision', async (req, res) => {
  try {
    await ensureAttemptOwnership(req, req.params.attemptId);
    const action = String(req.body?.action || '');
    if (!['approve', 'modify', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: 'action must be approve, modify or reject' });
    }
    const out = await decideAnswer({
      attemptId: req.params.attemptId,
      questionId: req.params.questionId,
      action: action as 'approve' | 'modify' | 'reject',
      marks: req.body?.marks,
      remarks: req.body?.remarks,
      actorId: actorOf(req),
    });
    res.json({ success: true, ...out });
  } catch (err) {
    fail(res, err, 'Failed to save the decision');
  }
});

router.post('/attempts/:attemptId/approve-all', async (req, res) => {
  try {
    await ensureAttemptOwnership(req, req.params.attemptId);
    res.json({ success: true, ...(await approveAllForAttempt(req.params.attemptId, actorOf(req))) });
  } catch (err) {
    fail(res, err, 'Failed to approve suggestions');
  }
});

router.post('/attempts/:attemptId/regrade', requireAiFeature('grading'), async (req, res) => {
  try {
    await ensureAttemptOwnership(req, req.params.attemptId);
    const ids = Array.isArray(req.body?.questionIds) ? req.body.questionIds.map(String) : undefined;
    const out = await requestRegrade(req.params.attemptId, ids, actorOf(req));
    res.status(out.status === 'refused' ? 409 : 202).json({ success: out.status !== 'refused', ...out });
  } catch (err) {
    fail(res, err, 'Failed to request re-grading');
  }
});

router.get('/exams/:examId/status', async (req, res) => {
  try {
    await ensureExamOwnership(req, req.params.examId);
    res.json({ success: true, ...(await gradingStatusForExam(req.params.examId)) });
  } catch (err) {
    fail(res, err, 'Failed to load grading status');
  }
});

export default router;
