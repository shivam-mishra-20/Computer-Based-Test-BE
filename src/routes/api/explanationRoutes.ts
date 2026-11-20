/**
 * Cached, teacher-checked explanations — /api/explanations (questionBank module).
 *
 *   POST /request                       staff: { questionId, classLevel, language?, curriculum?, regenerate? }
 *   GET  /question/:questionId          staff: every version + drafts · student: approved only, if eligible
 *   GET  /queue                         staff: drafts awaiting review
 *   POST /:id/decision                  staff: { action: approve|edit|reject, text?, keyConcept?, note? }
 */
import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { aiLimiter } from '../../middlewares/rateLimiter';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import {
  decideExplanation,
  explanationQueue,
  requestExplanation,
  staffExplanationsFor,
  studentExplanation,
} from '../../services/explanations/explanationService';

const router = Router();
router.use(authMiddleware);

const userOf = (req: Request) => (req as any).user as { id?: string; _id?: unknown; role?: string } | undefined;
const idOf = (req: Request) => String(userOf(req)?.id || userOf(req)?._id || '');

function fail(res: Response, err: any, fallback: string) {
  res.status(Number(err?.status) || (err?.name === 'CastError' ? 404 : 500)).json({ success: false, message: err?.message || fallback, code: err?.code });
}

function view(doc: any) {
  if (!doc) return doc;
  const { history, ...rest } = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return { ...rest, model: rest.modelId, history: (history || []).slice(-10) };
}

router.post('/request', requireStaffPermission('ai.generate'), aiLimiter, async (req, res) => {
  try {
    const { questionId, classLevel, language, curriculum, regenerate } = req.body || {};
    if (!questionId || !classLevel) return res.status(400).json({ success: false, message: 'questionId and classLevel are required' });
    const doc = await requestExplanation({ questionId: String(questionId), classLevel: String(classLevel), language, curriculum, actorId: idOf(req), regenerate: !!regenerate });
    res.status(doc.status === 'approved' ? 200 : 202).json({ success: true, explanation: view(doc) });
  } catch (err) {
    fail(res, err, 'Could not request an explanation');
  }
});

router.get('/question/:questionId', async (req, res) => {
  try {
    if (userOf(req)?.role === 'student') {
      // A student's class is resolved from the attempt they sat (server-side).
      const out = await studentExplanation({
        userId: idOf(req),
        questionId: req.params.questionId,
        language: req.query.language ? String(req.query.language) : undefined,
        curriculum: req.query.curriculum ? String(req.query.curriculum) : undefined,
      });
      return res.json({ success: true, ...out });
    }
    if (!['teacher', 'admin'].includes(String(userOf(req)?.role))) return res.status(403).json({ success: false, message: 'Access denied' });
    const classLevel = String(req.query.classLevel || '');
    if (!classLevel) return res.status(400).json({ success: false, message: 'classLevel is required' });
    const out = await staffExplanationsFor(req.params.questionId, classLevel);
    res.json({ success: true, currentVersion: out.currentVersion, explanations: out.explanations.map(view) });
  } catch (err) {
    fail(res, err, 'Could not load the explanation');
  }
});

router.get('/queue', requireStaffPermission('ai.read'), async (_req, res) => {
  try {
    res.json({ success: true, explanations: (await explanationQueue()).map(view) });
  } catch (err) {
    fail(res, err, 'Could not load the review queue');
  }
});

router.post('/:id/decision', requireStaffPermission('ai.generate'), async (req, res) => {
  try {
    const action = String(req.body?.action || '');
    if (!['approve', 'edit', 'reject'].includes(action)) return res.status(400).json({ success: false, message: 'action must be approve, edit or reject' });
    const doc = await decideExplanation({ id: req.params.id, action: action as 'approve' | 'edit' | 'reject', text: req.body?.text, keyConcept: req.body?.keyConcept, note: req.body?.note, actorId: idOf(req) });
    res.json({ success: true, explanation: view(doc) });
  } catch (err) {
    fail(res, err, 'Could not save the decision');
  }
});

export default router;
