/**
 * Lead service — one prospective student (one child) per phone number per
 * organization.
 *
 * ── Identity: one lead per child ────────────────────────────────────────────
 * The parent's phone number plus the child's name (services/agts/childIdentity)
 * picks the lead. Brothers and sisters on one number are separate leads; the
 * same child enquiring again — through any channel — lands on their own lead.
 * `findChildLead` finds that child among the family's leads; `saveChildLead`
 * updates it or creates the child's lead.
 *
 * ── Duplicate protection ────────────────────────────────────────────────────
 * A new child is written with an atomic upsert keyed on `{phoneNormalized,
 * studentKey}`, backed by the unique `one_lead_per_child` index. Two writes
 * racing for the same new child both upsert; the loser's E11000 is retried
 * once as an update.
 *
 * ── Before the per-child migration ──────────────────────────────────────────
 * A database that still holds the old unique index on the phone ALONE refuses
 * a sibling's lead (E11000 on `phoneNormalized`). `saveChildLead` reports that
 * as `LegacyFamilyIndex`, and callers write the sibling as a NOTE on the
 * family's lead instead — the other child is never overwritten. Run
 * `npm run migrate:lead-identity:apply` to move a database to per-child leads.
 *
 * ── Lifecycle ───────────────────────────────────────────────────────────────
 * new → contacted → qualified → agts_completed → counselling → applied →
 * offered / waitlisted → enrolled, plus follow_up, lost and nurture. The
 * automatic moves are facts, never decisions: to `agts_completed` when a test
 * is graded, and to `applied` when an application is submitted
 * (services/admissions) — each only from a status before it. Counselling,
 * offers, enrolment and loss are always a person's call.
 */

import { Types } from 'mongoose';
import Lead, { type ILead, type LeadStatus, type AgtsResultSnapshot } from '../../models/Lead';
import ScholarshipAttempt from '../../models/ScholarshipAttempt';
import { requireTenantScope } from '../../core/tenancy';
import { logAudit } from '../../utils/logger';
import { attemptDisplayName } from './agtsNaming';
import {
  CONSENT_TEXT,
  CONSENT_VERSION,
  escapeRegex,
  type LeadListQuery,
  type RegistrationInput,
} from './agtsValidation';
import { istNow } from '../admissions/calendar';
import { isLegacyFamilyIndexError, pickChildLead, studentKeyOf } from './childIdentity';

export class LeadNotFound extends Error {
  status = 404;
  code = 'LEAD_NOT_FOUND';
  constructor() {
    super('Lead not found');
  }
}

export interface Actor {
  id?: string;
  name?: string;
}

const actorId = (actor?: Actor) => (actor?.id && Types.ObjectId.isValid(actor.id) ? new Types.ObjectId(actor.id) : undefined);
const actorName = (actor?: Actor) => String(actor?.name || '').slice(0, 80);

/** Statuses a completed AGTS test may advance from. Anything later is left alone. */
const PRE_AGTS_STATUSES: LeadStatus[] = ['new', 'contacted', 'qualified'];

// ── Public writes ───────────────────────────────────────────────────────────

// ── One lead per child ──────────────────────────────────────────────────────

/** The database still has the old one-lead-per-phone index; see the header. */
export class LegacyFamilyIndex extends Error {
  constructor() {
    super('This database still allows one lead per phone number; run `npm run migrate:lead-identity:apply`.');
    this.name = 'LegacyFamilyIndex';
  }
}

/** Every lead on one phone number (the family), most recently updated first. */
export async function familyLeads(phoneNormalized: string, tag = 'agts:family') {
  return Lead.find({ ...requireTenantScope(tag), phoneNormalized }).sort({ updatedAt: -1 }).limit(20);
}

/** This child's lead on this phone number, or null when the child is new to us. */
export async function findChildLead(phoneNormalized: string, studentName: string, tag = 'agts:child'): Promise<ILead | null> {
  return pickChildLead(await familyLeads(phoneNormalized, tag), studentName);
}

/**
 * Write a child's lead with a Mongo update document. `existing` (from
 * findChildLead) is updated in place — and given its `studentKey` if it
 * predates per-child identity. Otherwise the child's lead is created by an
 * upsert on `{phoneNormalized, studentKey}`. Throws LegacyFamilyIndex when
 * the old phone-only unique index refuses a sibling.
 */
export async function saveChildLead(
  phoneNormalized: string,
  studentName: string,
  update: Record<string, any>,
  existing?: ILead | null,
): Promise<{ lead: ILead; created: boolean }> {
  const withKey = (key: string) => ({ ...update, $set: { ...(update.$set || {}), studentKey: key } });

  if (existing) {
    const lead = await Lead.findOneAndUpdate({ _id: existing._id }, withKey(existing.studentKey || studentKeyOf(existing.student?.name) || studentKeyOf(studentName)), {
      new: true,
      runValidators: true,
    });
    if (!lead) throw new LeadNotFound();
    return { lead, created: false };
  }

  const key = studentKeyOf(studentName);
  const run = async () => {
    const res: any = await Lead.findOneAndUpdate({ phoneNormalized, studentKey: key }, withKey(key), {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      runValidators: true,
      includeResultMetadata: true,
    });
    return { lead: res.value as ILead, created: !res.lastErrorObject?.updatedExisting };
  };
  try {
    return await run();
  } catch (err: any) {
    if (isLegacyFamilyIndexError(err)) throw new LegacyFamilyIndex();
    if (err?.code === 11000) return run(); // lost the insert race for this child — now an update
    throw err;
  }
}

/**
 * Before the per-child migration: a sibling is written as a NOTE on the
 * family's existing lead (and the channel recorded), so the other child's
 * details are never overwritten. Returns that lead.
 */
export async function noteOnFamilyLead(phoneNormalized: string, text: string, channel?: string, now = new Date()): Promise<ILead | null> {
  console.warn('[leads] sibling recorded as a note — this database still has one lead per phone; run `npm run migrate:lead-identity:apply`.');
  return Lead.findOneAndUpdate(
    { phoneNormalized },
    {
      $push: { notes: { $each: [{ text: text.slice(0, 2000), at: now, byName: 'System' }], $slice: -500 } },
      ...(channel ? { $addToSet: { channels: channel } } : {}),
    },
    { new: true },
  );
}

/** The other children on this lead's phone number, for the desk. */
export async function siblingsOf(lead: Pick<ILead, '_id' | 'phoneNormalized'>) {
  const rows = await Lead.find({ ...requireTenantScope('agts:siblings'), phoneNormalized: lead.phoneNormalized, _id: { $ne: lead._id } })
    .select('student.name admission status')
    .sort({ createdAt: 1 })
    .limit(10)
    .lean();
  return (rows as any[]).map((s) => ({
    _id: String(s._id),
    studentName: s.student?.name || '',
    classLevel: s.admission?.classLevel ?? null,
    stream: s.admission?.stream || '',
    status: s.status,
  }));
}

/**
 * Create or update the lead for a registration — this child's lead; a
 * brother or sister registering on the same number gets their own. Contact
 * details and consent are refreshed on every registration (the latest is the
 * most accurate); status, notes and history are never touched here.
 * `created` is true only for a child we had never heard from — the case staff
 * are alerted about.
 */
export async function upsertLeadFromRegistration(
  input: RegistrationInput,
  now = new Date(),
  session?: string,
): Promise<{ lead: ILead; created: boolean }> {
  const touch = input.attribution ? { ...input.attribution, capturedAt: now } : null;
  const set: Record<string, unknown> = {
    phone: input.phone,
    'student.name': input.studentName,
    'student.classLevel': input.classLevel,
    'guardian.name': input.guardianName,
    consent: { contact: true, version: CONSENT_VERSION, text: CONSENT_TEXT, grantedAt: now, channel: 'agts' },
  };
  // Optional fields only overwrite when supplied, so a second, sparser
  // registration does not erase a school or email the first one gave.
  if (input.email) set.email = input.email;
  if (input.school) set['student.school'] = input.school;
  if (input.board) set['student.board'] = input.board;
  if (touch) set['attribution.last'] = touch;

  const setOnInsert: Record<string, unknown> = {
    status: 'new',
    statusHistory: [{ to: 'new', at: now, automatic: true, note: 'Registered for AGTS' }],
  };
  if (touch) setOnInsert['attribution.first'] = touch;
  // A family new this season belongs to the session admissions are open for.
  if (session) setOnInsert['admission.session'] = session;

  const update = {
    $set: set,
    $setOnInsert: setOnInsert,
    $addToSet: { channels: 'agts', studentNames: input.studentName },
  };

  const existing = await findChildLead(input.phoneNormalized, input.studentName, 'agts:registration');
  try {
    return await saveChildLead(input.phoneNormalized, input.studentName, update, existing);
  } catch (err) {
    if (!(err instanceof LegacyFamilyIndex)) throw err;
    // Not migrated yet: a sibling's registration is noted on the family's lead,
    // which the attempt is linked to, instead of renaming the other child.
    const family = await noteOnFamilyLead(
      input.phoneNormalized,
      `AGAT registration for ${input.studentName} (Class ${input.classLevel}) — a brother or sister on this number`,
      'agts',
      now,
    );
    if (!family) throw err;
    return { lead: family, created: false };
  }
}

/** Count a newly started attempt against the lead. */
export async function recordAttemptStarted(leadId: Types.ObjectId, now = new Date()): Promise<void> {
  await Lead.updateOne(
    { _id: leadId },
    {
      $inc: { 'agts.attemptCount': 1 },
      $set: { 'agts.lastAttemptAt': now },
      $min: { 'agts.firstAttemptAt': now },
    },
  );
}

/**
 * Record a graded AGTS result on its lead: latest snapshot, completed count,
 * and the one automatic lifecycle step.
 */
export async function recordAgtsResult(leadId: Types.ObjectId, snapshot: AgtsResultSnapshot, now = new Date()): Promise<void> {
  await Lead.updateOne(
    { _id: leadId },
    {
      $set: { 'agts.latest': snapshot, 'agts.lastAttemptAt': snapshot.submittedAt || now },
      $inc: { 'agts.completedCount': 1 },
    },
  );
  // A separate write, conditional on the status it read, so a lead already in
  // counselling, enrolled or lost is never moved backwards by a new test — and
  // a concurrent admin change wins over this automatic one.
  const current = await Lead.findById(leadId).select('status').lean();
  if (current && PRE_AGTS_STATUSES.includes(current.status as LeadStatus)) {
    await Lead.updateOne(
      { _id: leadId, status: current.status },
      {
        $set: { status: 'agts_completed' },
        $push: { statusHistory: { from: current.status, to: 'agts_completed', at: now, automatic: true, note: 'AGTS test completed' } },
      },
    );
  }
}

/** The family asked for academic guidance from the result page. */
export async function recordGuidanceRequest(
  leadId: Types.ObjectId,
  input: { preferredTime: string; message: string; attemptId: string },
  now = new Date(),
): Promise<void> {
  const lead = await Lead.findById(leadId).select('guidance').lean();
  if (!lead) throw new LeadNotFound();
  // A double-click or a reload inside ten minutes is the same request.
  const last = lead.guidance?.requestedAt ? new Date(lead.guidance.requestedAt).getTime() : 0;
  const repeat = lead.guidance?.requested && now.getTime() - last < 10 * 60 * 1000;
  await Lead.updateOne(
    { _id: leadId },
    {
      $set: {
        'guidance.requested': true,
        'guidance.requestedAt': now,
        'guidance.preferredTime': input.preferredTime,
        'guidance.message': input.message,
        'guidance.attemptId': input.attemptId,
      },
      ...(repeat ? {} : { $inc: { 'guidance.count': 1 } }),
    },
  );
}

// ── Admin reads ─────────────────────────────────────────────────────────────

const LIST_PROJECTION =
  'phone phoneNormalized email student studentNames guardian status channels consent.contact consent.grantedAt agts followUpAt lastContactedAt lastContactChannel guidance.requested guidance.requestedAt guidance.preferredTime attribution.first.source attribution.first.medium attribution.first.campaign admission owner enquiry.count enquiry.lastAt enquiry.source application.submittedAt application.registrationId application.tokenIssuedAt offer.classLevel offer.stream offer.holdUntil enrolment.paidAt lastRemark testBooking.date testBooking.by demoBooking.date createdAt updatedAt';

/**
 * The filter every count shares: organization and channel. No channel means
 * AGTS leads only, which is what the /api/agts desk has always listed.
 */
function scopeFilter(query: Pick<LeadListQuery, 'channel' | 'session'>): Record<string, unknown> {
  const filter: Record<string, unknown> = { ...requireTenantScope('agts:leads') };
  const channel = query.channel ?? 'agts';
  if (channel !== 'all') filter.channels = channel;
  if (query.session) filter['admission.session'] = query.session;
  return filter;
}

function listFilter(query: LeadListQuery, now = new Date()): Record<string, unknown> {
  const filter: Record<string, unknown> = scopeFilter(query);
  if (query.statuses?.length) filter.status = { $in: query.statuses };
  else if (query.status) filter.status = query.status;
  if (query.classLevel) filter['student.classLevel'] = query.classLevel;
  if (query.admissionClass) filter['admission.classLevel'] = query.admissionClass;
  if (query.stream) filter['admission.stream'] = query.stream;
  if (query.owner === 'none') filter['owner.id'] = null;
  else if (query.owner && Types.ObjectId.isValid(query.owner)) filter['owner.id'] = new Types.ObjectId(query.owner);
  if (query.guidance) filter['guidance.requested'] = true;
  // Booked dates are IST calendar strings, so "from today" is a string compare.
  for (const [key, path] of [['testDate', 'testBooking.date'], ['demoDate', 'demoBooking.date']] as const) {
    const value = query[key];
    if (value === 'upcoming') filter[path] = { $gte: istNow(now).today };
    else if (value === 'none') filter[path] = { $in: [null, ''] };
    else if (value) filter[path] = value;
  }
  if (query.from || query.to) {
    const range: Record<string, Date> = {};
    if (query.from) range.$gte = query.from;
    if (query.to) range.$lte = query.to;
    filter['agts.lastAttemptAt'] = range;
  }
  if (query.followUp === 'due') {
    const endOfToday = new Date(now);
    endOfToday.setHours(23, 59, 59, 999);
    filter.followUpAt = { $ne: null, $lte: endOfToday };
  } else if (query.followUp === 'upcoming') {
    filter.followUpAt = { $gt: now };
  } else if (query.followUp === 'none') {
    filter.followUpAt = null;
  }
  if (query.search) {
    const digits = query.search.replace(/\D/g, '');
    const rx = new RegExp(escapeRegex(query.search), 'i');
    const or: Record<string, unknown>[] = [
      { 'student.name': rx },
      { studentNames: rx },
      { 'guardian.name': rx },
      { email: rx },
      { 'student.school': rx },
    ];
    if (digits.length >= 3) or.push({ phoneNormalized: new RegExp(escapeRegex(digits)) });
    filter.$or = or;
  }
  return filter;
}

const SORTS: Record<LeadListQuery['sort'], Record<string, 1 | -1>> = {
  recent: { updatedAt: -1 },
  created: { createdAt: -1 },
  score: { 'agts.latest.percentage': -1, updatedAt: -1 },
  followup: { followUpAt: 1, updatedAt: -1 },
  name: { 'student.name': 1, updatedAt: -1 },
};

// Names sort the way people read them: "aarav" next to "Aarav", not after "Zoya".
const NAME_COLLATION = { locale: 'en', strength: 2 };

export async function listLeads(query: LeadListQuery, now = new Date()) {
  const filter = listFilter(query, now);
  const skip = (query.page - 1) * query.limit;
  // Sorting by follow-up date is the follow-up queue: without an explicit
  // follow-up filter it lists only leads that have a date set.
  const sortFilter =
    query.sort === 'followup' && !('followUpAt' in filter) ? { ...filter, followUpAt: { $ne: null } } : filter;

  const [items, total, counts, due, guidance] = await Promise.all([
    (query.sort === 'name'
      ? Lead.find(sortFilter).collation(NAME_COLLATION)
      : Lead.find(sortFilter)
    )
      .select(LIST_PROJECTION)
      .sort(SORTS[query.sort])
      .skip(skip)
      .limit(query.limit)
      .lean(),
    Lead.countDocuments(sortFilter),
    Lead.aggregate([{ $match: scopeFilter(query) }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Lead.countDocuments(listFilter({ channel: query.channel, session: query.session, page: 1, limit: 1, sort: 'recent', followUp: 'due' }, now)),
    Lead.countDocuments(listFilter({ channel: query.channel, session: query.session, page: 1, limit: 1, sort: 'recent', guidance: true }, now)),
  ]);

  const byStatus: Record<string, number> = {};
  for (const row of counts as Array<{ _id: string; n: number }>) byStatus[row._id] = row.n;

  // Brothers and sisters on the same number, whatever the filters show.
  const phones = [...new Set((items as any[]).map((l) => l.phoneNormalized).filter(Boolean))];
  const family = phones.length
    ? await Lead.aggregate([
        { $match: { ...requireTenantScope('agts:siblings'), phoneNormalized: { $in: phones } } },
        { $group: { _id: '$phoneNormalized', n: { $sum: 1 } } },
      ])
    : [];
  const perPhone = new Map((family as Array<{ _id: string; n: number }>).map((r) => [r._id, r.n]));
  for (const item of items as any[]) item.siblingCount = Math.max(0, (perPhone.get(item.phoneNormalized) || 1) - 1);

  return {
    items,
    total,
    page: query.page,
    pages: Math.max(1, Math.ceil(total / query.limit)),
    summary: {
      byStatus,
      total: Object.values(byStatus).reduce((a, b) => a + b, 0),
      followUpsDue: due,
      guidanceRequests: guidance,
    },
  };
}

/**
 * A lead as staff see it. The application link's token hash stays on the
 * server: it is a credential's fingerprint, and no screen needs it.
 */
export function staffLeadView(lead: ILead | Record<string, any>): Record<string, any> {
  const plain: Record<string, any> = typeof (lead as ILead).toObject === 'function' ? (lead as ILead).toObject() : { ...lead };
  if (plain.application) {
    const { tokenHash, ...application } = plain.application;
    plain.application = { ...application, linkActive: Boolean(tokenHash) && new Date(application.tokenExpiresAt || 0).getTime() > Date.now() };
  }
  return plain;
}

export async function findScopedLead(leadId: string) {
  if (!Types.ObjectId.isValid(leadId)) throw new LeadNotFound();
  const lead = await Lead.findOne({ _id: new Types.ObjectId(leadId), ...requireTenantScope('agts:lead') });
  if (!lead) throw new LeadNotFound();
  return lead;
}

const ATTEMPT_SUMMARY =
  'attemptId scholarshipTestName classLevel status startedAt submittedAt durationMins totalScore maxScore scoring submitReason autoSubmitted program name';

export async function getLead(leadId: string) {
  const lead = await findScopedLead(leadId);
  const attempts = await ScholarshipAttempt.find({ leadId: lead._id, ...requireTenantScope('agts:lead-attempts') })
    .select(`${ATTEMPT_SUMMARY} questions`)
    .sort({ startedAt: -1 })
    .limit(50)
    .lean();
  return {
    lead: staffLeadView(lead),
    attempts: attempts.map(({ questions, ...attempt }: any) => ({
      ...attempt,
      displayName: attemptDisplayName({ ...attempt, questions }),
      questionCount: Array.isArray(questions) ? questions.length : 0,
    })),
    // Brothers and sisters on the same number — each their own enquiry.
    siblings: await siblingsOf(lead),
  };
}

export async function assertAttemptOfLead(leadId: string, attemptId: string) {
  const lead = await findScopedLead(leadId);
  const attempt = await ScholarshipAttempt.findOne({
    attemptId: String(attemptId || '').slice(0, 40),
    leadId: lead._id,
    ...requireTenantScope('agts:lead-attempt'),
  });
  if (!attempt) {
    const err: any = new Error('Attempt not found for this lead');
    err.status = 404;
    err.code = 'ATTEMPT_NOT_FOUND';
    throw err;
  }
  return { lead, attempt };
}

// ── Admin writes ────────────────────────────────────────────────────────────

export async function updateLeadStatus(leadId: string, status: LeadStatus, note: string, actor: Actor) {
  const lead = await findScopedLead(leadId);
  const from = lead.status;
  const now = new Date();
  lead.status = status;
  lead.statusHistory.push({ from, to: status, at: now, by: actorId(actor), byName: actorName(actor), note: note.slice(0, 500) });
  if (note) lead.notes.push({ text: `Status → ${status}: ${note}`, at: now, by: actorId(actor), byName: actorName(actor) });
  await lead.save();
  await logAudit(actor.id, 'agts.lead.status', String(lead._id), { from, to: status });
  return staffLeadView(lead);
}

/**
 * A staff remark ("Parent will visit on Sunday", "Fees too high"). Marked as
 * a remark so the desk can show staff remarks apart from the system's own
 * notes, and copied to `lastRemark` so the family list can show the newest
 * one in a column without loading every note.
 */
export async function addLeadNote(leadId: string, text: string, actor: Actor) {
  const lead = await findScopedLead(leadId);
  const at = new Date();
  lead.notes.push({ text, at, by: actorId(actor), byName: actorName(actor), kind: 'remark' });
  lead.set('lastRemark', { text: text.slice(0, 300), at, byName: actorName(actor) });
  if (lead.notes.length > 500) lead.notes.splice(0, lead.notes.length - 500);
  await lead.save();
  await logAudit(actor.id, 'agts.lead.note', String(lead._id));
  return staffLeadView(lead);
}

export class RemarkError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RemarkError';
  }
}

type NoteDoc = ILead['notes'][number] & { deleteOne?: () => void };

/** A staff remark on this lead. System notes (no `kind`) are history and cannot be changed. */
function findRemark(lead: ILead, noteId: string): NoteDoc {
  const notes = lead.notes as unknown as { id(id: string): NoteDoc | null };
  const note = Types.ObjectId.isValid(noteId) ? notes.id(noteId) : null;
  if (!note) throw new RemarkError(404, 'NOTE_NOT_FOUND', 'That remark no longer exists.');
  if (note.kind !== 'remark') throw new RemarkError(409, 'NOTE_NOT_EDITABLE', 'Only staff remarks can be changed; the system’s own notes are kept as they are.');
  return note;
}

const isAuthor = (note: NoteDoc, actor: Actor) => Boolean(note.by && actor.id && String(note.by) === String(actor.id));

/** The newest remaining remark is the list's "latest remark" (or none). */
function refreshLastRemark(lead: ILead) {
  let newest: NoteDoc | null = null;
  for (const note of lead.notes as NoteDoc[]) {
    if (note.kind === 'remark' && (!newest || new Date(note.at).getTime() >= new Date(newest.at).getTime())) newest = note;
  }
  lead.set('lastRemark', newest ? { text: newest.text.slice(0, 300), at: newest.at, byName: newest.byName } : undefined);
}

/**
 * Edit a remark. Only its author may: someone else's words must not change
 * while still carrying their name. The remark keeps its original time and
 * gains `editedAt`.
 */
export async function editLeadRemark(leadId: string, noteId: string, text: string, actor: Actor) {
  const lead = await findScopedLead(leadId);
  const note = findRemark(lead, noteId);
  if (!isAuthor(note, actor)) throw new RemarkError(403, 'NOTE_NOT_YOURS', 'You can only edit your own remarks.');
  if (note.text !== text) {
    note.text = text;
    note.editedAt = new Date();
    refreshLastRemark(lead);
    await lead.save();
    await logAudit(actor.id, 'agts.lead.note-edit', String(lead._id), { noteId });
  }
  return staffLeadView(lead);
}

/**
 * Delete a remark: its author, or a staff member who may delete families
 * (`moderator`, i.e. `enquiries.delete`) — so an admin can remove a remark
 * written in error by anyone. The audit row records that it happened, not the text.
 */
export async function deleteLeadRemark(leadId: string, noteId: string, actor: Actor, { moderator = false }: { moderator?: boolean } = {}) {
  const lead = await findScopedLead(leadId);
  const note = findRemark(lead, noteId);
  const own = isAuthor(note, actor);
  if (!own && !moderator) throw new RemarkError(403, 'NOTE_NOT_YOURS', 'You can only delete your own remarks.');
  (lead.notes as unknown as { pull(id: unknown): void }).pull(note._id);
  refreshLastRemark(lead);
  await lead.save();
  await logAudit(actor.id, 'agts.lead.note-delete', String(lead._id), { noteId, own });
  return staffLeadView(lead);
}

export async function setLeadFollowUp(leadId: string, followUpAt: Date | null, note: string, actor: Actor) {
  const lead = await findScopedLead(leadId);
  lead.followUpAt = followUpAt;
  const when = followUpAt ? followUpAt.toISOString().slice(0, 10) : 'cleared';
  lead.notes.push({
    text: `Follow-up ${followUpAt ? `set for ${when}` : 'cleared'}${note ? `: ${note}` : ''}`,
    at: new Date(),
    by: actorId(actor),
    byName: actorName(actor),
  });
  await lead.save();
  await logAudit(actor.id, 'agts.lead.follow-up', String(lead._id), { followUpAt: followUpAt ? followUpAt.toISOString() : null });
  return staffLeadView(lead);
}

/**
 * An admin opened a call or WhatsApp to the family. Status is NOT changed
 * automatically. `purpose` names the message chosen ("Admission confirmed"),
 * so the desk can show which confirmations a family has been sent.
 */
export async function logLeadContact(leadId: string, channel: string, actor: Actor, purpose = '') {
  const lead = await findScopedLead(leadId);
  const now = new Date();
  const entry = { channel, at: now, by: actorId(actor), byName: actorName(actor), ...(purpose ? { purpose } : {}) };
  await Lead.updateOne(
    { _id: lead._id },
    {
      $set: { lastContactedAt: now, lastContactChannel: channel },
      $push: { contactLog: { $each: [entry], $slice: -200 } },
    },
  );
  await logAudit(actor.id, 'agts.lead.contact', String(lead._id), { channel, ...(purpose ? { purpose } : {}) });
  return { lastContactedAt: now, lastContactChannel: channel };
}
