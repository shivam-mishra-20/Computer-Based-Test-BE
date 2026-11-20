/**
 * Weekly parent summaries.
 *
 *   facts    computed IN CODE from official records for one verified
 *            parent→ward link and one week (Mon–Sun, IST): attendance (the
 *            canonical calculation the student sees), tests whose results the
 *            teacher PUBLISHED, averages vs the previous week, subjects below
 *            60%. Nothing about any other student.
 *   wording  the AI turns the facts into 2-4 plain sentences + next steps. It
 *            gets no name (only "your child"), and its text is rejected if it
 *            states any number the facts do not contain, or medical /
 *            psychological / behavioural claims. Rejected or unavailable AI →
 *            a template written from the facts alone. Facts are never invented.
 *   delivery a draft first. The institute delivers after previewing, or turns
 *            on autoDeliver (OrgPolicy.ai.parentSummary). A parent can opt out
 *            per ward. One summary per (parent, ward, week) — a unique index —
 *            and delivery is an atomic draft→delivered transition, so it can
 *            never be sent twice.
 */
import { Types } from 'mongoose';
import ParentSummary, { type IParentSummary } from '../../models/ParentSummary';
import GuardianLink from '../../models/GuardianLink';
import { ai, pickModel } from '../../ai';
import { aiFeatureRefusal } from '../../core/ai/featureGate';
import { reserveMetered, PlanLimitReached } from '../../core/subscriptions/usage';
import { withoutTenantScope } from '../../core/tenancy';

export const SUMMARY_PROMPT_VERSION = 'parent-summary-v1-2026-10-31';

/**
 * OFF unless PARENT_SUMMARIES_ENABLED=true (2026-11-03 production-readiness).
 *
 * Not exposed until two things are verified on real data, which the code
 * cannot do for itself:
 *   - ACCESS: a summary reaches a parent only through a VERIFIED GuardianLink.
 *     Those exist only on the platform runtime; the original Abhigyan
 *     deployment (/api, no organization) has no parent↔student relationship at
 *     all — no link records and no parent fields on student accounts — so it
 *     can never produce a summary, and must not appear to offer one.
 *   - SOURCE DATA: attendance and published results feed the facts; whether
 *     an institute's records are complete enough to describe a week to a
 *     parent is a judgement for that institute, made on a preview.
 * While off, every route answers 404 FEATURE_NOT_AVAILABLE and the service
 * refuses, so no path (staff, parent, script) creates or reveals a summary.
 */
export function parentSummariesEnabled(): boolean {
  return String(process.env.PARENT_SUMMARIES_ENABLED || '').toLowerCase() === 'true';
}

export const PARENT_SUMMARIES_UNAVAILABLE = 'Weekly parent summaries are not available yet.';

function assertEnabled(): void {
  if (!parentSummariesEnabled()) throw Object.assign(new Error(PARENT_SUMMARIES_UNAVAILABLE), { status: 404, code: 'FEATURE_NOT_AVAILABLE' });
}
const IST_OFFSET_MS = 330 * 60_000;

function httpError(status: number, message: string, code?: string): Error {
  return Object.assign(new Error(message), { status, code });
}

/** Monday 00:00 IST of the week containing `at`, as a UTC instant. */
export function weekStartIst(at = new Date()): Date {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const day = (ist.getUTCDay() + 6) % 7; // Monday = 0
  const mondayIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - day);
  return new Date(mondayIst - IST_OFFSET_MS);
}

export interface SummaryFacts {
  week: { start: string; end: string };
  attendance: { present: number; absent: number; total: number; percentage: number } | null;
  attendanceNote?: string;
  tests: Array<{ title: string; subject: string | null; percentage: number }>;
  averageThisWeek: number | null;
  averagePreviousWeek: number | null;
  change: number | null;
  subjectsNeedingAttention: string[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const avg = (xs: number[]) => (xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

export async function computeFacts(orgId: string, parentId: string, studentId: string, weekStart: Date): Promise<SummaryFacts> {
  const weekEnd = new Date(weekStart.getTime() + 7 * 86_400_000 - 1);
  const prevStart = new Date(weekStart.getTime() - 7 * 86_400_000);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const guardians = require('../../core/guardians/guardians');

  // Results: only what the teacher PUBLISHED (wardResults verifies the link).
  const results: Array<{ exam: { title?: string; subject?: string } | null; percentage: number | null; submittedAt?: string }> =
    await guardians.wardResults(orgId, parentId, studentId);
  const inRange = (r: any, from: Date, to: Date) => r.submittedAt && new Date(r.submittedAt) >= from && new Date(r.submittedAt) <= to;
  const thisWeek = results.filter((r) => typeof r.percentage === 'number' && inRange(r, weekStart, weekEnd));
  const lastWeek = results.filter((r) => typeof r.percentage === 'number' && inRange(r, prevStart, new Date(weekStart.getTime() - 1)));
  const tests = thisWeek.map((r) => ({ title: String(r.exam?.title || 'Test').slice(0, 120), subject: r.exam?.subject || null, percentage: round1(r.percentage as number) }));
  const averageThisWeek = avg(tests.map((t) => t.percentage));
  const averagePreviousWeek = avg(lastWeek.map((r) => r.percentage as number));

  const bySubject = new Map<string, number[]>();
  for (const t of tests) if (t.subject) bySubject.set(t.subject, [...(bySubject.get(t.subject) || []), t.percentage]);
  const subjectsNeedingAttention = [...bySubject.entries()].filter(([, ps]) => (avg(ps) ?? 100) < 60).map(([s]) => s);

  // Attendance: the canonical calculation, where this institute has it.
  let attendance: SummaryFacts['attendance'] = null;
  let attendanceNote: string | undefined;
  try {
    await guardians.wardAttendance(orgId, parentId, studentId, {}); // access + module + availability checks
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const absentService = require('../absentCalculationService').default;
    const to = new Date(Math.min(weekEnd.getTime(), Date.now()));
    const stats = await absentService.calculateStats(studentId, weekStart, to);
    const total = Number(stats.expectedDays) || 0;
    const absent = Number(stats.absentDays) || 0;
    attendance = { present: Math.max(0, total - absent), absent, total, percentage: total ? Math.round(((total - absent) / total) * 100) : 0 };
  } catch (err: any) {
    attendanceNote = err?.code === 'WARD_NOT_VERIFIED' ? undefined : 'Attendance is not tracked in this app for your institute.';
    if (err?.code === 'WARD_NOT_VERIFIED') throw err;
  }

  return {
    week: { start: weekStart.toISOString(), end: weekEnd.toISOString() },
    attendance,
    attendanceNote,
    tests,
    averageThisWeek,
    averagePreviousWeek,
    change: averageThisWeek !== null && averagePreviousWeek !== null ? round1(averageThisWeek - averagePreviousWeek) : null,
    subjectsNeedingAttention,
  };
}

/** Every number in `text` must appear in the facts. */
export function numbersAreFromFacts(text: string, facts: SummaryFacts): boolean {
  const allowed = new Set<string>();
  const add = (n: unknown) => {
    if (typeof n === 'number' && Number.isFinite(n)) {
      allowed.add(String(n));
      allowed.add(String(Math.round(n)));
      allowed.add(String(Math.abs(n)));
      allowed.add(String(Math.round(Math.abs(n))));
    }
  };
  const a = facts.attendance;
  if (a) [a.present, a.absent, a.total, a.percentage].forEach(add);
  [facts.averageThisWeek, facts.averagePreviousWeek, facts.change, facts.tests.length].forEach(add);
  facts.tests.forEach((t) => add(t.percentage));
  for (const t of facts.tests) for (const m of t.title.match(/\d+(?:\.\d+)?/g) || []) allowed.add(m);
  const found = text.match(/\d+(?:\.\d+)?/g) || [];
  return found.every((n) => allowed.has(n) || allowed.has(String(Number(n))));
}

const FORBIDDEN_CLAIMS = /\b(adhd|autis|dyslex|depress|anxiety|disorder|diagnos|lazy|careless|attitude|behaviou?r problem|mental|medical|therapy)\b/i;

export function templateWording(f: SummaryFacts): { headline: string; text: string; nextSteps: string[] } {
  const parts: string[] = [];
  if (f.attendance) parts.push(`This week your child attended ${f.attendance.present} of ${f.attendance.total} days (${f.attendance.percentage}%).`);
  if (f.tests.length) {
    parts.push(`${f.tests.length === 1 ? 'One test result was' : `${f.tests.length} test results were`} published, with an average of ${f.averageThisWeek}%.`);
    if (f.change !== null) parts.push(f.change >= 0 ? `That is ${f.change} points higher than the previous week.` : `That is ${Math.abs(f.change)} points lower than the previous week.`);
  } else {
    parts.push('No new test results were published this week.');
  }
  if (f.subjectsNeedingAttention.length) parts.push(`${f.subjectsNeedingAttention.join(', ')} could use some extra practice.`);
  const nextSteps = f.subjectsNeedingAttention.length
    ? [`Encourage a short daily revision of ${f.subjectsNeedingAttention[0]}.`, 'Ask your child to share the corrected test with you.']
    : ['Keep up the regular study routine.', 'Ask your child what they learned this week.'];
  return { headline: f.tests.length ? `Weekly update: average ${f.averageThisWeek}%` : 'Weekly update', text: parts.join(' '), nextSteps };
}

async function aiWording(facts: SummaryFacts) {
  const { value, result } = await ai.chatJSONResult<any>(
    [
      {
        role: 'system',
        content:
          'You write a short, warm weekly progress note to a parent about their child, from FACTS given as JSON. Rules: use ONLY these facts; never invent or estimate marks, attendance or progress; do not state any number that is not in the facts; call the student "your child"; no medical, psychological or behavioural claims; 2-4 sentences; then up to 3 practical next steps for the parent. Return ONLY JSON {"headline": string, "text": string, "nextSteps": [string]}.',
      },
      { role: 'user', content: JSON.stringify(facts) },
    ],
    { model: pickModel('fast'), temperature: 0.3, maxTokens: 600, label: 'parent-summary', feature: 'parent_summary', validate: (v) => (typeof v?.text === 'string' && v.text.trim() ? null : 'missing text') },
  );
  const headline = String(value.headline || '').slice(0, 200);
  const text = String(value.text || '').slice(0, 3000);
  const nextSteps: string[] = Array.isArray(value.nextSteps) ? value.nextSteps.filter((s: unknown) => typeof s === 'string').map((s: string) => s.slice(0, 300)).slice(0, 3) : [];
  const all = [headline, text, ...nextSteps].join(' ');
  if (!numbersAreFromFacts(all, facts) || FORBIDDEN_CLAIMS.test(all)) return null;
  return { headline, text, nextSteps, provider: result.provider, modelId: result.model };
}

/**
 * Create (or return) the summary for one verified link and week. Never
 * delivers by itself unless `deliver` is set.
 */
export async function generateSummary(input: { orgId: string; parentId: string; studentId: string; weekStart?: Date; actorId?: string; deliver?: boolean }): Promise<IParentSummary> {
  assertEnabled();
  const weekStart = input.weekStart || weekStartIst(new Date(Date.now() - 7 * 86_400_000));
  const key = { parentId: new Types.ObjectId(input.parentId), studentId: new Types.ObjectId(input.studentId), weekStart };
  const existing = await ParentSummary.findOne(key);
  if (existing) return input.deliver && existing.status === 'draft' ? deliverSummary(String(existing._id), input.actorId) : existing;

  const link: any = await withoutTenantScope('parent-summary:link', () =>
    GuardianLink.findOne({ orgId: input.orgId, parentId: input.parentId, studentId: input.studentId, status: 'verified' }).lean(),
  );
  if (!link) throw httpError(404, 'No verified parent–student link.', 'WARD_NOT_VERIFIED');

  const facts = await computeFacts(input.orgId, input.parentId, input.studentId, weekStart);
  let wording: { headline: string; text: string; nextSteps: string[]; provider?: string; modelId?: string } | null = null;
  let kind: 'ai' | 'template' = 'template';
  const refusal = await aiFeatureRefusal(input.orgId, 'parent_summary');
  if (!refusal) {
    try {
      await reserveMetered({
        orgId: input.orgId,
        resource: 'aiGenerationsMonthly',
        actor: { id: input.actorId || 'system', role: input.actorId ? 'staff' : 'system' },
        metadata: { feature: 'parent_summary', studentId: input.studentId },
        idempotencyKey: `parent-summary:${input.parentId}:${input.studentId}:${weekStart.toISOString().slice(0, 10)}`,
      });
      wording = await aiWording(facts).catch(() => null);
      if (wording) kind = 'ai';
    } catch (error) {
      if (!(error instanceof PlanLimitReached)) throw error;
    }
  }
  const final = wording || templateWording(facts);
  let doc: IParentSummary;
  try {
    doc = await ParentSummary.create({
      ...key,
      weekEnd: new Date(weekStart.getTime() + 7 * 86_400_000 - 1),
      facts,
      headline: final.headline,
      text: final.text,
      nextSteps: final.nextSteps,
      wording: kind,
      status: link.summaryOptOut ? 'skipped' : 'draft',
      skipReason: link.summaryOptOut ? 'The parent opted out of weekly summaries.' : undefined,
      provider: wording?.provider,
      modelId: wording?.modelId,
      promptVersion: SUMMARY_PROMPT_VERSION,
    });
  } catch (error: any) {
    if (error?.code === 11000) return (await ParentSummary.findOne(key))!;
    throw error;
  }
  return input.deliver && doc.status === 'draft' ? deliverSummary(String(doc._id), input.actorId) : doc;
}

/** draft → delivered, atomically: a second call delivers nothing. */
export async function deliverSummary(id: string, actorId?: string): Promise<IParentSummary> {
  assertEnabled();
  const doc = await ParentSummary.findOneAndUpdate(
    { _id: id, status: 'draft' },
    { $set: { status: 'delivered', deliveredAt: new Date(), ...(actorId && Types.ObjectId.isValid(actorId) ? { approvedBy: new Types.ObjectId(actorId) } : {}) } },
    { new: true },
  );
  if (!doc) {
    const current = await ParentSummary.findById(id);
    if (!current) throw httpError(404, 'Summary not found');
    return current; // already delivered / skipped — never sent twice
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createAndSendNotification } = require('../notificationService');
    await createAndSendNotification({
      userId: String(doc.parentId),
      title: doc.headline || 'Weekly update',
      body: doc.text.slice(0, 160),
      type: 'general',
      data: { type: 'parent_summary', summaryId: String(doc._id), screen: '/(parent)/summaries' },
    });
  } catch (err) {
    console.error('[parent-summary] notification failed:', (err as Error).message);
  }
  return doc;
}

/** Weekly run for one organization (inside its tenant context). */
export async function runWeeklyForOrg(orgId: string, opts: { deliver: boolean; weekStart?: Date }): Promise<{ links: number; created: number }> {
  assertEnabled();
  const links: any[] = await withoutTenantScope('parent-summary:links', () =>
    GuardianLink.find({ orgId, status: 'verified' }).select('parentId studentId').limit(5000).lean(),
  );
  let created = 0;
  for (const l of links) {
    try {
      await generateSummary({ orgId, parentId: String(l.parentId), studentId: String(l.studentId), weekStart: opts.weekStart, deliver: opts.deliver });
      created += 1;
    } catch (err) {
      console.error(`[parent-summary] ${orgId} link ${l._id}:`, (err as Error).message);
    }
  }
  return { links: links.length, created };
}

/** Hourly tick: run each organization whose configured day/hour (IST) is now. */
export function scheduleParentSummaries(): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cron = require('node-cron');
    cron.schedule(
      '5 * * * *',
      async () => {
        const now = new Date(Date.now() + IST_OFFSET_MS);
        const day = now.getUTCDay();
        const hour = now.getUTCHours();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { forEachOrg, currentOrgId } = require('../../core/tenancy');
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const OrgPolicy = require('../../models/OrgPolicy').default;
        await forEachOrg('parent-summary', async () => {
          const orgId = currentOrgId();
          if (!orgId) return;
          const policy: any = await OrgPolicy.findOne({ orgId }).select('ai').lean();
          const ps = policy?.ai?.parentSummary;
          if (!ps?.enabled) return;
          if ((ps.dayOfWeek ?? 0) !== day || (ps.hour ?? 18) !== hour) return;
          const out = await runWeeklyForOrg(orgId, { deliver: !!ps.autoDeliver });
          console.log(`[parent-summary] ${orgId}: ${out.created}/${out.links} summaries (${ps.autoDeliver ? 'delivered' : 'drafts for preview'})`);
        });
      },
      { timezone: 'UTC' },
    );
    console.log('✅ [parent-summary] weekly scheduler armed (per-institute day/hour, IST)');
  } catch (err) {
    console.error('[parent-summary] scheduler not started:', (err as Error).message);
  }
}
