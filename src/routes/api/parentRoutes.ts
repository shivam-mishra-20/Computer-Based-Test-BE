/**
 * What a signed-in parent can do — and nothing else.
 *
 * Every route here requires the `parent` role, and every read goes through
 * core/guardians, which re-checks a VERIFIED link in the parent's own
 * organization on each call. The organization comes from the signed token
 * (`req.user.orgId`), never from a parameter. A student id in the URL is a
 * question the server answers only for that parent's verified wards; for any
 * other id — unverified, revoked, from another institute or invented — it
 * answers the same 404.
 *
 * `authMiddleware` confines a parent token to this router (plus its own account
 * and the app-shell context call), so a parent cannot reach the teacher- or
 * student-shaped routes elsewhere even where those branch on role.
 */

import { Router, Request, Response } from 'express';
import { authMiddleware, requireRole } from '../../middlewares/authMiddleware';
import { guardianVerifyLimiter } from '../../middlewares/rateLimiter';
import {
  findWardByCredentials,
  GuardianLinkError,
  requestLink,
  wardAttendance,
  wardProgress,
  wardResults,
  wardsOf,
} from '../../core/guardians/guardians';
import { logAudit } from '../../utils/logger';

const router = Router();

const WARD_NOT_VERIFIED =
  "We couldn't verify that student. Check the student code and the student's registered phone number with your institute.";

function sessionOf(req: Request): { id: string; orgId: string } | null {
  const user = (req as Request & { user?: { id?: string; orgId?: string } }).user;
  if (!user?.id || !user.orgId) return null;
  return { id: String(user.id), orgId: String(user.orgId) };
}

router.get('/wards', authMiddleware, requireRole('parent'), async (req: Request, res: Response) => {
  const who = sessionOf(req);
  if (!who) return res.status(403).json({ message: 'This account is not attached to an institute.' });
  try {
    return res.json(await wardsOf(who.orgId, who.id));
  } catch {
    return res.status(500).json({ message: 'Could not load your wards.' });
  }
});

router.get(
  '/wards/:studentId/results',
  authMiddleware,
  requireRole('parent'),
  async (req: Request, res: Response) => {
    const who = sessionOf(req);
    if (!who) return res.status(403).json({ message: 'This account is not attached to an institute.' });
    try {
      return res.json({ results: await wardResults(who.orgId, who.id, req.params.studentId) });
    } catch (err) {
      if (err instanceof GuardianLinkError) {
        return res.status(err.httpStatus).json({ message: err.message, code: err.code });
      }
      return res.status(500).json({ message: 'Could not load results.' });
    }
  },
);

/** Weekly summaries are off until verified (parentSummariesEnabled); a parent sees nothing of them. */
async function summariesAvailable(res: Response): Promise<boolean> {
  const svc = await import('../../services/parentSummary/parentSummaryService');
  if (svc.parentSummariesEnabled()) return true;
  res.status(404).json({ code: 'FEATURE_NOT_AVAILABLE', message: svc.PARENT_SUMMARIES_UNAVAILABLE });
  return false;
}

/**
 * Weekly progress summaries this parent has been SENT (drafts the institute
 * has not delivered are not shown), for verified wards only.
 */
router.get('/summaries', authMiddleware, requireRole('parent'), async (req: Request, res: Response) => {
  if (!(await summariesAvailable(res))) return;
  const who = sessionOf(req);
  if (!who) return res.status(403).json({ message: 'This account is not attached to an institute.' });
  try {
    const ParentSummary = (await import('../../models/ParentSummary')).default;
    const rows = await ParentSummary.find({ orgId: who.orgId, parentId: who.id, status: 'delivered' } as never)
      .select('studentId weekStart weekEnd headline text nextSteps deliveredAt facts')
      .sort({ weekStart: -1 })
      .limit(52)
      .lean();
    return res.json({ summaries: rows });
  } catch {
    return res.status(500).json({ message: 'Could not load summaries.' });
  }
});

/** A parent can stop (or restart) weekly summaries for one ward. */
router.put('/summaries/preferences', authMiddleware, requireRole('parent'), async (req: Request, res: Response) => {
  if (!(await summariesAvailable(res))) return;
  const who = sessionOf(req);
  if (!who) return res.status(403).json({ message: 'This account is not attached to an institute.' });
  const studentId = String(req.body?.studentId || '');
  if (!studentId || typeof req.body?.optOut !== 'boolean') {
    return res.status(400).json({ message: 'studentId and optOut are required.' });
  }
  try {
    const GuardianLink = (await import('../../models/GuardianLink')).default;
    const { withoutTenantScope } = await import('../../core/tenancy');
    const updated = await withoutTenantScope('parent:summary-preference', () =>
      GuardianLink.findOneAndUpdate(
        { orgId: who.orgId, parentId: who.id, studentId, status: 'verified' },
        { $set: { summaryOptOut: req.body.optOut } },
        { new: true },
      ).lean(),
    );
    if (!updated) return res.status(404).json({ message: WARD_NOT_VERIFIED, code: 'WARD_NOT_VERIFIED' });
    return res.json({ studentId, optOut: !!(updated as { summaryOptOut?: boolean }).summaryOptOut });
  } catch {
    return res.status(500).json({ message: 'Could not save your preference.' });
  }
});

/** A verified ward's attendance (same records and counts the student sees). */
router.get(
  '/wards/:studentId/attendance',
  authMiddleware,
  requireRole('parent'),
  async (req: Request, res: Response) => {
    const who = sessionOf(req);
    if (!who) return res.status(403).json({ message: 'This account is not attached to an institute.' });
    const month = Number(req.query.month) || undefined;
    const year = Number(req.query.year) || undefined;
    try {
      return res.json(await wardAttendance(who.orgId, who.id, req.params.studentId, { month, year }));
    } catch (err) {
      if (err instanceof GuardianLinkError) {
        return res.status(err.httpStatus).json({ message: err.message, code: err.code });
      }
      return res.status(500).json({ message: 'Could not load attendance.' });
    }
  },
);

/** A verified ward's progress — published results only. */
router.get(
  '/wards/:studentId/progress',
  authMiddleware,
  requireRole('parent'),
  async (req: Request, res: Response) => {
    const who = sessionOf(req);
    if (!who) return res.status(403).json({ message: 'This account is not attached to an institute.' });
    try {
      return res.json(await wardProgress(who.orgId, who.id, req.params.studentId));
    } catch (err) {
      if (err instanceof GuardianLinkError) {
        return res.status(err.httpStatus).json({ message: err.message, code: err.code });
      }
      return res.status(500).json({ message: 'Could not load progress.' });
    }
  },
);

/**
 * Ask to follow another child.
 *
 * Same proof as registration — student code and the student's phone — and the
 * link it creates is PENDING until an administrator verifies it. There is no
 * route that edits an existing link's student.
 */
router.post(
  '/wards/link-request',
  authMiddleware,
  requireRole('parent'),
  guardianVerifyLimiter,
  async (req: Request, res: Response) => {
    const who = sessionOf(req);
    if (!who) return res.status(403).json({ message: 'This account is not attached to an institute.' });
    try {
      const ward = await findWardByCredentials(who.orgId, req.body?.wardCode, req.body?.wardPhone);
      if (!ward) return res.status(400).json({ code: 'WARD_NOT_VERIFIED', message: WARD_NOT_VERIFIED });
      const link = await requestLink({ orgId: who.orgId, parentId: who.id, studentId: ward._id });
      await logAudit(who.id, 'guardian.link.request', String(link._id), { status: link.status });
      return res.status(201).json({
        status: link.status,
        message:
          link.status === 'verified'
            ? 'This student is already linked to your account.'
            : 'Request sent. Your institute will confirm it before the student appears here.',
      });
    } catch {
      return res.status(500).json({ message: 'Could not send the request. Please try again.' });
    }
  },
);

export default router;
