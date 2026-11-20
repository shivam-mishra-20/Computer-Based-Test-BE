/**
 * AI administration — /api/ai-admin.
 *
 *   GET  /health          provider/route/breaker/quota/queue status (no secrets)
 *   POST /health/check    run a live minimal call per routed model
 *   GET  /usage           this institute: entitlement, monthly allowance,
 *                         used/remaining, by feature, by provider/model, failures
 *   GET  /policy          this institute's AI switches (OrgPolicy.ai)
 *   PUT  /policy          change them — can only turn features OFF or set the
 *                         parent-summary schedule; never grants beyond the plan
 *   GET  /dead-letters    AI jobs that failed for good (BullMQ failed sets) —
 *                         THIS institute's only; ids and reasons, no content
 *   POST /dead-letters/:queue/:jobId/retry   queue one again (attempts restart)
 *
 * Staff with `org.settings` (institute admins). Usage and policy are always the
 * caller's OWN organization (from the principal, never a header).
 */
import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { currentOrgId, tenantScope } from '../../core/tenancy';
import { getEntitlement } from '../../core/entitlements/resolve';
import { usageSummary } from '../../core/subscriptions/usage';
import { AI_FEATURES } from '../../core/ai/featureGate';
import { aiHealthSnapshot, runAiHealthChecks } from '../../services/aiHealth';
import AiUsageEvent from '../../models/AiUsageEvent';
import { listDeadLetters, retryDeadLetter, type AiJobData, type AiQueueName } from '../../queues/aiQueues';
import OrgPolicy from '../../models/OrgPolicy';

const router = Router();
router.use(authMiddleware, requireStaffPermission('org.settings'));

const fail = (res: Response, err: any, fallback: string) =>
  res.status(Number(err?.status) || 500).json({ success: false, message: err?.message || fallback });

function period(req: Request): string {
  const p = String(req.query.period || '');
  if (/^\d{4}-\d{2}$/.test(p)) return p;
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

router.get('/health', async (_req, res) => {
  try {
    res.json({ success: true, ...(await aiHealthSnapshot()) });
  } catch (err) {
    fail(res, err, 'Failed to read AI health');
  }
});

let lastCheckAt = 0;
router.post('/health/check', async (_req, res) => {
  try {
    // Live checks spend real (free) quota: at most one run a minute per process.
    if (Date.now() - lastCheckAt < 60_000) {
      return res.status(429).json({ success: false, message: 'A health check ran less than a minute ago.' });
    }
    lastCheckAt = Date.now();
    const results = await runAiHealthChecks();
    res.json({ success: true, checkedAt: new Date().toISOString(), results });
  } catch (err) {
    fail(res, err, 'Failed to run the health check');
  }
});

router.get('/usage', async (req, res) => {
  try {
    const orgId = currentOrgId();
    const p = period(req);
    const match = { period: p, ...tenantScope() };
    const [byFeature, byRoute, failures] = await Promise.all([
      AiUsageEvent.aggregate([
        { $match: match },
        { $group: { _id: '$feature', calls: { $sum: 1 }, ok: { $sum: { $cond: ['$ok', 1, 0] } }, tokens: { $sum: '$totalTokens' } } },
        { $sort: { calls: -1 } },
      ]),
      AiUsageEvent.aggregate([
        { $match: { ...match, ok: true } },
        { $group: { _id: { provider: '$provider', model: '$modelId' }, calls: { $sum: 1 }, tokens: { $sum: '$totalTokens' }, costUsd: { $sum: '$costUsd' } } },
        { $sort: { calls: -1 } },
      ]),
      AiUsageEvent.aggregate([
        { $match: { ...match, ok: false } },
        { $group: { _id: '$errorCode', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
    ]);
    let plan: Record<string, unknown> = { note: 'Legacy deployment: not limited by a plan.' };
    if (orgId) {
      const entitlement = await getEntitlement(orgId);
      const usage = await usageSummary(orgId, entitlement);
      const ai = usage.aiGenerationsMonthly;
      plan = {
        aiModuleEnabled: entitlement.modules.includes('ai'),
        limitsEnforced: entitlement.limitsEnforced,
        monthlyAllowance: ai?.limit ?? null,
        used: ai?.used ?? null,
        remaining: ai && ai.limit !== null && ai.used !== null ? Math.max(0, ai.limit - ai.used) : null,
        unit: 'AI requests (one per generation, one per graded submission)',
      };
    }
    res.json({
      success: true,
      period: p,
      plan,
      byFeature: byFeature.map((r) => ({ feature: r._id, calls: r.calls, succeeded: r.ok, tokens: r.tokens })),
      byProvider: byRoute.map((r) => ({ provider: r._id.provider, model: r._id.model, calls: r.calls, tokens: r.tokens, costUsd: r.costUsd })),
      failures: failures.map((r) => ({ code: r._id || 'UNKNOWN', count: r.count })),
    });
  } catch (err) {
    fail(res, err, 'Failed to read AI usage');
  }
});

router.get('/policy', async (_req, res) => {
  try {
    const orgId = currentOrgId();
    if (!orgId) return res.json({ success: true, policy: {}, features: AI_FEATURES, note: 'Legacy deployment has no institute policy.' });
    const doc: any = await OrgPolicy.findOne({ orgId }).select('ai').lean();
    res.json({ success: true, policy: doc?.ai || {}, features: AI_FEATURES });
  } catch (err) {
    fail(res, err, 'Failed to read the AI policy');
  }
});

router.put('/policy', async (req, res) => {
  try {
    const orgId = currentOrgId();
    if (!orgId) return res.status(400).json({ success: false, message: 'AI policy is per institute; this deployment has none.' });
    const body = req.body || {};
    const update: Record<string, unknown> = {};
    if (Array.isArray(body.disabledFeatures)) {
      update['ai.disabledFeatures'] = [...new Set<string>(body.disabledFeatures.map(String))].filter((f) => f in AI_FEATURES);
    }
    if (body.parentSummary && typeof body.parentSummary === 'object') {
      const ps = body.parentSummary;
      if (typeof ps.enabled === 'boolean') update['ai.parentSummary.enabled'] = ps.enabled;
      if (typeof ps.autoDeliver === 'boolean') update['ai.parentSummary.autoDeliver'] = ps.autoDeliver;
      if (Number.isInteger(ps.dayOfWeek) && ps.dayOfWeek >= 0 && ps.dayOfWeek <= 6) update['ai.parentSummary.dayOfWeek'] = ps.dayOfWeek;
      if (Number.isInteger(ps.hour) && ps.hour >= 0 && ps.hour <= 23) update['ai.parentSummary.hour'] = ps.hour;
    }
    if (!Object.keys(update).length) return res.status(400).json({ success: false, message: 'Nothing to update.' });
    const doc: any = await OrgPolicy.findOneAndUpdate({ orgId }, { $set: update, $setOnInsert: { orgId } }, { new: true, upsert: true }).lean();
    res.json({ success: true, policy: doc?.ai || {} });
  } catch (err) {
    fail(res, err, 'Failed to save the AI policy');
  }
});

// ── Dead letters ─────────────────────────────────────────────────────────────
// A failed job's payload names its organization; a caller sees and retries
// only its own (the legacy deployment, with no organization, only jobs that
// carry none).
//
// Retry re-queues the BullMQ job. Its processor re-reads the record first and
// skips one that is already finished, so a retry never overwrites an outcome —
// it re-runs work a crash left unfinished. A failed grading, hint or
// explanation is re-run by the teacher's own Regrade / Regenerate / Request
// again. Timetable and document jobs are not retryable here: their staged
// upload is deleted when they fail, so the owner uploads again.
const DEAD_LETTER_QUEUES: AiQueueName[] = ['ai-grading', 'ai-doubt-tutor', 'ai-interactive', 'ai-document-import', 'ai-timetable', 'ai-parent-summary'];
const RETRYABLE_QUEUES = new Set<AiQueueName>(['ai-grading', 'ai-doubt-tutor', 'ai-interactive']);
const ownedByCaller = () => {
  const orgId = currentOrgId() || null;
  return (d: AiJobData) => (d?.orgId || null) === orgId;
};

router.get('/dead-letters', async (req, res) => {
  try {
    const wanted = String(req.query.queue || '');
    const names = DEAD_LETTER_QUEUES.filter((q) => !wanted || q === wanted);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const mine = ownedByCaller();
    const items = (await Promise.all(names.map((q) => listDeadLetters(q, mine, limit)))).flat();
    items.sort((a, b) => String(b.failedAt || '').localeCompare(String(a.failedAt || '')));
    res.json({ success: true, items: items.slice(0, limit), retryable: [...RETRYABLE_QUEUES] });
  } catch (err) {
    fail(res, err, 'Failed to read failed AI jobs');
  }
});

router.post('/dead-letters/:queue/:jobId/retry', async (req, res) => {
  try {
    const queue = req.params.queue as AiQueueName;
    if (!RETRYABLE_QUEUES.has(queue)) return res.status(400).json({ success: false, message: 'Jobs on this queue cannot be retried from here.' });
    const outcome = await retryDeadLetter(queue, req.params.jobId, ownedByCaller());
    if (outcome === 'not_found') return res.status(404).json({ success: false, message: 'No such failed job.' });
    if (outcome === 'not_failed') return res.status(409).json({ success: false, message: 'That job is not in the failed state.' });
    res.json({ success: true, outcome });
  } catch (err) {
    fail(res, err, 'Failed to retry the job');
  }
});

export default router;
