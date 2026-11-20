/**
 * "Why you lost marks" — /api/insights (results module).
 *
 *   GET  /attempts/:attemptId                  student: their own published attempt's analysis
 *   POST /attempts/:attemptId/practice-set     student: a practice test from the existing bank
 *   GET  /tag-suggestions                      staff: chapter/topic suggestions awaiting review
 *   POST /tag-suggestions/:id/decision         staff: { action: approve|edit|reject, subject?, chapter?, topic? }
 */
import { Router, type Request, type Response } from 'express';
import { authMiddleware, requireRole } from '../../middlewares/authMiddleware';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import QuestionTagSuggestion from '../../models/QuestionTagSuggestion';
import { attemptInsights, buildPracticeSet, decideClassification } from '../../services/insights/marksInsightService';

const router = Router();
router.use(authMiddleware);

const idOf = (req: Request) => String((req as any).user?.id || (req as any).user?._id || '');
function fail(res: Response, err: any, fallback: string) {
  res.status(Number(err?.status) || (err?.name === 'CastError' ? 404 : 500)).json({ success: false, message: err?.message || fallback, code: err?.code });
}

router.get('/attempts/:attemptId', requireRole('student'), async (req, res) => {
  try {
    res.json({ success: true, ...(await attemptInsights(req.params.attemptId, idOf(req))) });
  } catch (err) {
    fail(res, err, 'Could not load the analysis');
  }
});

router.post('/attempts/:attemptId/practice-set', requireRole('student'), async (req, res) => {
  try {
    const count = Number(req.body?.count) || 10;
    res.status(201).json({ success: true, ...(await buildPracticeSet(req.params.attemptId, idOf(req), count)) });
  } catch (err) {
    fail(res, err, 'Could not build a practice set');
  }
});

router.get('/tag-suggestions', requireStaffPermission('questions.update'), async (_req, res) => {
  try {
    const rows = await QuestionTagSuggestion.find({ status: 'pending_review' }).sort({ updatedAt: -1 }).limit(100).lean();
    res.json({ success: true, suggestions: rows });
  } catch (err) {
    fail(res, err, 'Could not load suggestions');
  }
});

router.post('/tag-suggestions/:id/decision', requireStaffPermission('questions.update'), async (req, res) => {
  try {
    const action = String(req.body?.action || '');
    if (!['approve', 'edit', 'reject'].includes(action)) return res.status(400).json({ success: false, message: 'action must be approve, edit or reject' });
    const doc = await decideClassification({ id: req.params.id, action: action as 'approve' | 'edit' | 'reject', ...req.body, actorId: idOf(req) });
    res.json({ success: true, suggestion: doc });
  } catch (err) {
    fail(res, err, 'Could not save the decision');
  }
});

export default router;
