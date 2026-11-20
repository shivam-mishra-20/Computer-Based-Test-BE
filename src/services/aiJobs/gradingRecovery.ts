/**
 * Re-queue written-answer gradings whose queue entry was lost.
 *
 * A submission queues its grading fire-and-forget, and while Redis is down
 * that enqueue WAITS for Redis rather than failing the answers. If the process
 * restarts while it waits — or Redis comes back without its data — the
 * answers stay 'queued' with nothing in the queue to grade them, and the
 * teacher's review shows "queued" for ever (publishing is blocked until every
 * written answer has a decision).
 *
 * This sweep finds rounds still 'queued'/'processing' after the stale window
 * whose BullMQ job is gone, and queues them again with the same deterministic
 * job id. It never re-reserves usage (the round was metered when it was first
 * queued) and never touches a round whose job is waiting, running, delayed
 * (deferred for capacity) or failed for good (the failure path owns that).
 * Selects by state and age only, outside any tenant scope (reviewed bypass),
 * and re-enters each attempt's organization to enqueue.
 */
import Attempt from '../../models/Attempt';
import { withoutTenantScope } from '../../core/tenancy/context';
import { aiQueueJobInfo, aiQueuesPersistent, enqueueAiJob } from '../../queues/aiQueues';

const staleMs = () => {
  const v = Number(process.env.AI_JOB_STALE_MS);
  return Number.isFinite(v) && v > 0 ? v : 120_000;
};
const ALIVE = ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'];

export async function recoverQueuedGradings(now = Date.now()): Promise<{ checked: number; requeued: number }> {
  const out = { checked: 0, requeued: 0 };
  if (!aiQueuesPersistent()) return out;
  return withoutTenantScope('ai-grading:recover-lost-jobs', async () => {
    const rows: any[] = await Attempt.find({
      'answers.aiGrading.status': { $in: ['queued', 'processing'] },
      updatedAt: { $lt: new Date(now - staleMs()) },
    })
      .select('_id orgId answers.aiGrading')
      .limit(300)
      .lean();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { runWithTenant } = require('../../core/tenancy');
    for (const a of rows) {
      const rounds = new Set<number>(
        (a.answers || [])
          .filter((x: any) => x.aiGrading && ['queued', 'processing'].includes(x.aiGrading.status))
          .map((x: any) => Number(x.aiGrading.round || 1)),
      );
      for (const round of rounds) {
        out.checked += 1;
        const jobId = `grade-${a._id}-r${round}`;
        let info;
        try {
          info = await aiQueueJobInfo('ai-grading', jobId);
        } catch (error) {
          console.warn('[ai-grading] recovery stopped: the queue cannot be read:', (error as Error).message);
          return out;
        }
        if (info && (ALIVE.includes(info.state) || info.state === 'failed')) continue;
        const orgId = a.orgId ? String(a.orgId) : null;
        const enqueue = () =>
          enqueueAiJob('ai-grading', { orgId, feature: 'grading', payload: { attemptId: String(a._id), round } }, { jobId, priority: 10 });
        try {
          await (orgId ? runWithTenant({ orgId, source: 'job' }, enqueue) : enqueue());
          out.requeued += 1;
          console.warn(`[ai-grading] recovered ${jobId}: answers were still ${info ? `queued after the job ${info.state}` : 'queued with no queue entry'}; re-enqueued`);
        } catch (error) {
          console.error(`[ai-grading] could not re-enqueue ${jobId}:`, (error as Error).message);
        }
      }
    }
    return out;
  });
}
