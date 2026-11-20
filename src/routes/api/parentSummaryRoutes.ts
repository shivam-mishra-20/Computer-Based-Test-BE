/**
 * Weekly parent summaries, institute side — /api/parent-summaries.
 * Staff with `org.settings`. Always the caller's own organization.
 *
 *   POST /preview          { parentId, studentId, weekStart? } → a draft, NOT delivered
 *   GET  /                 ?week=YYYY-MM-DD → this institute's summaries for that week
 *   POST /:id/deliver      send one draft to the parent (once, ever)
 *   POST /run              { deliver?: boolean, weekStart? } → drafts (or deliveries) for every verified link
 *
 * Parents read their own delivered summaries at /api/parent/summaries.
 */
import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { currentOrgId } from '../../core/tenancy';
import ParentSummary from '../../models/ParentSummary';
import {
  PARENT_SUMMARIES_UNAVAILABLE,
  deliverSummary,
  generateSummary,
  parentSummariesEnabled,
  runWeeklyForOrg,
  weekStartIst,
} from '../../services/parentSummary/parentSummaryService';

const router = Router();
router.use(authMiddleware, requireStaffPermission('org.settings'));
// Off until access and source data are verified (parentSummariesEnabled).
router.use((_req, res, next) => {
  if (!parentSummariesEnabled()) return res.status(404).json({ success: false, code: 'FEATURE_NOT_AVAILABLE', message: PARENT_SUMMARIES_UNAVAILABLE });
  return next();
});

const idOf = (req: Request) => String((req as any).user?.id || (req as any).user?._id || '');
function fail(res: Response, err: any, fallback: string) {
  res.status(Number(err?.status || err?.httpStatus) || 500).json({ success: false, message: err?.message || fallback, code: err?.code });
}
function weekFrom(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  return weekStartIst(new Date(`${value}T12:00:00+05:30`));
}
function orgOrFail(res: Response): string | null {
  const orgId = currentOrgId();
  if (!orgId) {
    res.status(400).json({ success: false, message: 'Parent summaries are per institute; this deployment has none.' });
    return null;
  }
  return orgId;
}

router.post('/preview', async (req, res) => {
  try {
    const orgId = orgOrFail(res);
    if (!orgId) return;
    const { parentId, studentId } = req.body || {};
    if (!parentId || !studentId) return res.status(400).json({ success: false, message: 'parentId and studentId are required' });
    const doc = await generateSummary({ orgId, parentId: String(parentId), studentId: String(studentId), weekStart: weekFrom(req.body?.weekStart), actorId: idOf(req) });
    res.json({ success: true, summary: doc });
  } catch (err) {
    fail(res, err, 'Could not prepare the summary');
  }
});

router.get('/', async (req, res) => {
  try {
    const weekStart = weekFrom(req.query.week) || weekStartIst(new Date(Date.now() - 7 * 86_400_000));
    const rows = await ParentSummary.find({ weekStart })
      .populate('parentId', 'name')
      .populate('studentId', 'name classLevel batch')
      .sort({ updatedAt: -1 })
      .limit(500)
      .lean();
    res.json({ success: true, weekStart, summaries: rows });
  } catch (err) {
    fail(res, err, 'Could not load summaries');
  }
});

router.post('/:id/deliver', async (req, res) => {
  try {
    res.json({ success: true, summary: await deliverSummary(req.params.id, idOf(req)) });
  } catch (err) {
    fail(res, err, 'Could not deliver the summary');
  }
});

router.post('/run', async (req, res) => {
  try {
    const orgId = orgOrFail(res);
    if (!orgId) return;
    const out = await runWeeklyForOrg(orgId, { deliver: req.body?.deliver === true, weekStart: weekFrom(req.body?.weekStart) });
    res.json({ success: true, ...out });
  } catch (err) {
    fail(res, err, 'Could not run the weekly summaries');
  }
});

export default router;
