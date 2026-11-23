/**
 * Doubt Tutor — /api/doubt-tutor. Gated on the `doubts` module (app.ts) and,
 * for anything that calls a model, on the AI plan module + the institute's
 * doubt_tutor switch + the monthly allowance (inside the service).
 *
 *   POST /doubts/:doubtId/request        ask for a tutor reply to a student message
 *   GET  /doubts/:doubtId/status         student: status words only · staff: drafts
 *   GET  /queue                          staff: drafts awaiting review
 *   POST /drafts/:draftId/decision       staff: { action: approve|edit|reject, hints?, note? }
 *   POST /drafts/:draftId/regenerate     staff: a new, metered round
 *
 * Access is the Doubts module's own rule (canAccessDoubt / visibilityFilter),
 * so who may see a tutor draft can never drift from who may see the thread.
 */
import { Router, type Request, type Response } from 'express';
import { Types } from 'mongoose';
import Doubt from '../../models/Doubt';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { aiLimiter } from '../../middlewares/rateLimiter';
import { canAccessDoubt, type DoubtViewer, type DoubtViewerRole } from '../../services/doubtService';
import {
  decideTutorDraft,
  regenerateTutorDraft,
  requestTutorReply,
  studentTutorStatus,
  teacherTutorQueue,
} from '../../services/doubtTutor/doubtTutorService';

const router = Router();
router.use(authMiddleware);

/**
 * The AI tutor was removed from both apps (the institute's app and the
 * platform app) on 2026-11-21. Phones still on an older build show its
 * buttons until they update, so every realm refuses NEW tutor work here:
 * asking for hints, regenerating, and approving/editing a pending draft into
 * the chat. Reads are untouched, and past tutor replies stay in the chat as
 * ordinary teacher messages. `DOUBT_TUTOR=on` restores it (the platform's
 * per-institute OrgPolicy doubt_tutor switch then applies again as before).
 */
function tutorRetired(): boolean {
  return String(process.env.DOUBT_TUTOR || '').trim().toLowerCase() !== 'on';
}

function refuseRetired(res: Response) {
  return res.status(410).json({
    success: false,
    code: 'DOUBT_TUTOR_OFF',
    message: 'The AI tutor is not available. Your teacher will reply to your doubt.',
  });
}

function viewerOf(req: Request): (DoubtViewer & { name?: string }) | null {
  const u = (req as any).user;
  const id = (u?._id || u?.id)?.toString();
  const role = u?.role;
  if (!id || !['student', 'teacher', 'admin'].includes(role)) return null;
  return { id, role: role as DoubtViewerRole, name: u?.name };
}

function fail(res: Response, err: any, fallback: string) {
  const status = Number(err?.status) || (err?.name === 'CastError' ? 404 : 500);
  res.status(status).json({ success: false, message: err?.message || fallback, code: err?.code });
}

/** A draft as staff see it. `teacherOnlyAnswer` is for staff only and stays here. */
function staffDraft(d: any) {
  return {
    _id: d._id,
    doubtId: d.doubtId,
    messageId: d.messageId,
    round: d.round,
    status: d.status,
    student: d.studentId && typeof d.studentId === 'object' ? { _id: d.studentId._id, name: d.studentId.name, classLevel: d.studentId.classLevel, batch: d.studentId.batch } : d.studentId,
    questionText: d.questionText,
    readFromImage: !!d.readFromImage,
    subject: d.subject,
    chapter: d.chapter,
    topic: d.topic,
    concept: d.concept,
    hints: d.hints || [],
    teacherOnlyAnswer: d.teacherOnlyAnswer,
    answerLeakSuspected: !!d.answerLeakSuspected,
    failureMessage: d.failureMessage,
    finalHints: d.finalHints,
    provider: d.provider,
    model: d.modelId,
    promptVersion: d.promptVersion,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

router.post('/doubts/:doubtId/request', aiLimiter, async (req, res) => {
  if (tutorRetired()) return refuseRetired(res);
  try {
    const viewer = viewerOf(req);
    if (!viewer) return res.status(403).json({ success: false, message: 'Access denied' });
    const draft = await requestTutorReply({
      doubtId: req.params.doubtId,
      messageId: typeof req.body?.messageId === 'string' ? req.body.messageId : undefined,
      viewer,
    });
    if (viewer.role === 'student') {
      const statuses = await studentTutorStatus(req.params.doubtId);
      return res.status(202).json({ success: true, statuses });
    }
    res.status(202).json({ success: true, draft: staffDraft(draft) });
  } catch (err) {
    fail(res, err, 'Could not request a tutor reply');
  }
});

router.get('/doubts/:doubtId/status', async (req, res) => {
  try {
    const viewer = viewerOf(req);
    if (!viewer) return res.status(403).json({ success: false, message: 'Access denied' });
    if (!Types.ObjectId.isValid(req.params.doubtId)) return res.status(404).json({ success: false, message: 'Doubt not found' });
    const doubt: any = await Doubt.findById(req.params.doubtId).select('student teacher messages.sender');
    if (!doubt) return res.status(404).json({ success: false, message: 'Doubt not found' });
    if (!canAccessDoubt(doubt, viewer)) return res.status(403).json({ success: false, message: 'You do not have access to this conversation' });
    if (viewer.role === 'student') return res.json({ success: true, statuses: await studentTutorStatus(req.params.doubtId) });
    const drafts = await teacherTutorQueue(viewer, { doubtId: req.params.doubtId });
    res.json({ success: true, drafts: drafts.map(staffDraft) });
  } catch (err) {
    fail(res, err, 'Could not load the tutor status');
  }
});

router.get('/queue', async (req, res) => {
  try {
    const viewer = viewerOf(req);
    if (!viewer || viewer.role === 'student') return res.status(403).json({ success: false, message: 'Only teachers review tutor replies.' });
    const drafts = await teacherTutorQueue(viewer);
    res.json({ success: true, drafts: drafts.map(staffDraft) });
  } catch (err) {
    fail(res, err, 'Could not load the review queue');
  }
});

router.post('/drafts/:draftId/decision', async (req, res) => {
  if (tutorRetired()) return refuseRetired(res);
  try {
    const viewer = viewerOf(req);
    if (!viewer || viewer.role === 'student') return res.status(403).json({ success: false, message: 'Only teachers review tutor replies.' });
    const action = String(req.body?.action || '');
    if (!['approve', 'edit', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: 'action must be approve, edit or reject' });
    }
    const out = await decideTutorDraft({
      draftId: req.params.draftId,
      action: action as 'approve' | 'edit' | 'reject',
      hints: Array.isArray(req.body?.hints) ? req.body.hints.map(String) : undefined,
      note: req.body?.note,
      viewer,
    });
    res.json({ success: true, draft: staffDraft(out.draft) });
  } catch (err) {
    fail(res, err, 'Could not save the decision');
  }
});

router.post('/drafts/:draftId/regenerate', aiLimiter, async (req, res) => {
  if (tutorRetired()) return refuseRetired(res);
  try {
    const viewer = viewerOf(req);
    if (!viewer || viewer.role === 'student') return res.status(403).json({ success: false, message: 'Only teachers can ask for a new draft.' });
    const draft = await regenerateTutorDraft(req.params.draftId, viewer);
    res.status(202).json({ success: true, draft: staffDraft(draft) });
  } catch (err) {
    fail(res, err, 'Could not regenerate the draft');
  }
});

export default router;
