/**
 * Staff availability — who is in class and who is free, for one day.
 *
 * Read by the teacher app's "Staffroom" card so any teacher can see, slot by
 * slot, which colleagues are teaching and which are free (to swap a class, ask
 * for a substitute, or find someone for a doubt session).
 *
 * It is a VIEW over data that already exists and stores nothing:
 *   classes  — the day's `Schedule` rows (weekly `regular` + dated `custom`)
 *   leave    — approved `Leave` rows covering the date
 *   day off  — `Holiday` overrides, with Sunday off by default (the same
 *              calendar rule the Daily Working Hours report uses)
 *
 * ── Rules that are easy to get wrong ────────────────────────────────────────
 * 1. Teacher identity. `Schedule.teacherId` may be an ObjectId, a Firebase UID
 *    or — for old rows — the teacher's NAME. Matching is delegated to
 *    `TeacherIdentityIndex`, the resolver the Teacher Report already trusts.
 * 2. One person, one row. The roster can hold the same teacher twice (a Mongo
 *    account plus a Firebase-synced one). A colleague list that shows "Archit"
 *    twice — once busy, once free — answers the question wrongly, so people
 *    are grouped by normalised name for display.
 * 3. Combined sessions. One class taught to several batches together is stored
 *    as several rows at the same time in the same room (valid per the schedule
 *    policy engine). Those collapse into ONE session with several batches;
 *    otherwise a teacher looks double-booked.
 * 4. Free vs. not here. A teacher with no class that day is "not scheduled",
 *    not "free" — they may not be on campus at all. The app shows them apart.
 *
 * "Now" is deliberately NOT computed here: the server clock is not the
 * institute's clock, and the client re-evaluates every minute without a
 * network round trip. The response is the same all day, which is also what
 * makes it cacheable.
 */

import { TeacherIdentityIndex, parseDateOnly, timeToMinutes, toYMD } from '../dailyHoursService';

// ─── Shapes ──────────────────────────────────────────────────────────────────

export type SessionKind = 'class' | 'exam' | 'event';

export interface AvailabilitySession {
  start: string; // "HH:MM"
  end: string; // "HH:MM"
  subject: string;
  classLevel: string;
  batches: string[];
  room: number | null;
  kind: SessionKind;
  /** A dated (custom) session rather than the weekly timetable. */
  special: boolean;
}

export interface AvailabilityTeacher {
  id: string;
  name: string;
  isMe: boolean;
  /** Approved full-day leave covering this date. */
  onLeave: boolean;
  /** Approved half-day leave — which half is not recorded, so it is a flag only. */
  halfDay: boolean;
  sessions: AvailabilitySession[];
}

export interface StaffAvailability {
  date: string;
  dayOfWeek: number;
  dayOff: { kind: 'holiday' | 'weekly-off'; name: string } | null;
  /** The day's time columns: every distinct session window, in order. */
  slots: Array<{ start: string; end: string }>;
  teachers: AvailabilityTeacher[];
  /** Sessions with no teacher assigned (TBA). Counted, never attributed. */
  unassignedSessions: number;
  generatedAt: string;
}

export interface AssembleInput {
  dateKey: string;
  dayOfWeek: number;
  viewerId?: string | null;
  users: Array<{ _id: any; name?: string; firebaseUid?: string }>;
  /** Regular rows for this weekday + custom rows dated today, already loaded. */
  schedules: any[];
  leaves: any[];
  holidays: Array<{ type?: string; name?: string }>;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const PLACEHOLDER_NAMES = new Set(['', 'tba', 'tbd', 'n/a', 'na', 'none', '-']);

function cleanName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function nameKey(value: unknown): string {
  const name = cleanName(value).toLowerCase();
  return PLACEHOLDER_NAMES.has(name) ? '' : `name:${name}`;
}

/** Looks like an id (ObjectId / Firebase UID) rather than a human name. */
function looksLikeId(value: string): boolean {
  return /^[0-9a-f]{24}$/i.test(value) || (/^[A-Za-z0-9_-]{20,}$/.test(value) && !/\s/.test(value));
}

function batchesOf(doc: any): string[] {
  const multi = Array.isArray(doc?.batches) ? doc.batches : [];
  const list = multi.map(cleanName).filter(Boolean);
  if (list.length === 0) {
    const single = cleanName(doc?.batch);
    if (single) list.push(single);
  }
  return list;
}

/** "9:5" / "09:05" → "09:05"; malformed → null. */
function normaliseTime(value: unknown): string | null {
  const minutes = timeToMinutes(typeof value === 'string' ? value : null);
  if (minutes === null) return null;
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * End time for a row. A missing/invalid end, or one not after the start,
 * becomes a one-hour block — the same choice `resolveEndTimeSlot` makes, so a
 * malformed row still occupies the teacher rather than vanishing.
 */
function sessionWindow(doc: any): { start: string; end: string } | null {
  const start = normaliseTime(doc?.startTimeSlot ?? doc?.startTimeslot);
  if (!start) return null;
  const end = normaliseTime(doc?.endTimeSlot ?? doc?.endTimeslot);
  const s = timeToMinutes(start) as number;
  if (end && (timeToMinutes(end) as number) > s) return { start, end };
  const e = Math.min(s + 60, 23 * 60 + 59);
  return { start, end: `${String(Math.floor(e / 60)).padStart(2, '0')}:${String(e % 60).padStart(2, '0')}` };
}

function kindOf(doc: any): SessionKind | null {
  const type = String(doc?.type || 'class');
  if (type === 'holiday') return null; // a holiday marker occupies nobody
  if (type === 'exam' || type === 'event') return type;
  return 'class';
}

function byStartThenEnd(a: { start: string; end: string }, b: { start: string; end: string }): number {
  return a.start.localeCompare(b.start) || a.end.localeCompare(b.end);
}

/**
 * Collapse combined sessions: same window + room + subject + class becomes one
 * session carrying every batch. Different classes at the same time stay apart —
 * that is a genuine clash and should look like one.
 */
export function mergeCombinedSessions(sessions: AvailabilitySession[]): AvailabilitySession[] {
  const merged = new Map<string, AvailabilitySession>();
  for (const s of sessions) {
    const key = [s.start, s.end, s.room ?? '', s.subject.toLowerCase(), s.classLevel.toLowerCase(), s.kind].join('|');
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...s, batches: [...s.batches] });
      continue;
    }
    for (const b of s.batches) if (!existing.batches.includes(b)) existing.batches.push(b);
    existing.special = existing.special || s.special;
  }
  return Array.from(merged.values()).sort(byStartThenEnd);
}

// ─── Assembly (pure) ─────────────────────────────────────────────────────────

export function assembleStaffAvailability(input: AssembleInput): Omit<StaffAvailability, 'generatedAt'> {
  const identity = new TeacherIdentityIndex(input.users);

  // Display identity: one entry per person, keyed by normalised name (rule 2).
  // A nameless account keeps its own id.
  const displayKeyOfUser = new Map<string, string>();
  const people = new Map<string, AvailabilityTeacher & { userIds: Set<string> }>();

  const ensurePerson = (key: string, name: string, userId?: string) => {
    let person = people.get(key);
    if (!person) {
      person = {
        id: userId || key,
        name,
        isMe: false,
        onLeave: false,
        halfDay: false,
        sessions: [],
        userIds: new Set<string>(),
      };
      people.set(key, person);
    }
    if (userId) person.userIds.add(userId);
    return person;
  };

  for (const user of input.users) {
    const userId = String(user._id);
    const name = cleanName(user.name);
    const key = nameKey(name) || `id:${userId}`;
    displayKeyOfUser.set(userId, key);
    ensurePerson(key, name || 'Teacher', userId);
  }

  /** Row → display key, or '' when the row names nobody (TBA). */
  const personFor = (rawId: unknown, rawName: unknown): { key: string; name: string } | null => {
    const id = rawId ? String(rawId).trim() : '';
    const name = cleanName(rawName);
    const resolved = identity.resolve(id, name);
    if (resolved) {
      const key = displayKeyOfUser.get(resolved) as string;
      return { key, name: people.get(key)?.name || name };
    }
    // Not on the roster (or an ambiguous id). A readable name still identifies
    // someone a colleague would recognise; a bare id does not.
    const fallbackName = name || (id && !looksLikeId(id) ? id : '');
    const key = nameKey(fallbackName);
    return key ? { key, name: fallbackName } : null;
  };

  let unassignedSessions = 0;
  const rawByPerson = new Map<string, AvailabilitySession[]>();

  for (const doc of input.schedules) {
    const kind = kindOf(doc);
    if (!kind) continue;
    const window = sessionWindow(doc);
    if (!window) continue;

    const who = personFor(doc.teacherId, doc.teacherName);
    if (!who) {
      unassignedSessions += 1;
      continue;
    }
    ensurePerson(who.key, who.name);

    const list = rawByPerson.get(who.key) || [];
    list.push({
      start: window.start,
      end: window.end,
      subject: cleanName(doc.subject) || cleanName(doc.title) || 'Class',
      classLevel: cleanName(String(doc.classLevel ?? '')).replace(/^class\s*/i, ''),
      batches: batchesOf(doc),
      room: Number.isFinite(Number(doc.roomNumber)) && doc.roomNumber !== null ? Number(doc.roomNumber) : null,
      kind,
      special: doc.scheduleType === 'custom',
    });
    rawByPerson.set(who.key, list);
  }

  for (const [key, list] of rawByPerson) {
    const person = people.get(key);
    if (person) person.sessions = mergeCombinedSessions(list);
  }

  for (const leave of input.leaves) {
    const who = personFor(leave.teacherId, leave.teacherName);
    if (!who) continue;
    const person = people.get(who.key);
    if (!person) continue;
    if (leave.leaveType === 'half_day') person.halfDay = true;
    else person.onLeave = true;
  }

  if (input.viewerId) {
    const viewerKey = displayKeyOfUser.get(String(input.viewerId));
    const me = viewerKey ? people.get(viewerKey) : undefined;
    if (me) me.isMe = true;
  }

  // Columns: every distinct window anyone is actually occupied in.
  const slotKeys = new Map<string, { start: string; end: string }>();
  for (const person of people.values()) {
    for (const s of person.sessions) slotKeys.set(`${s.start}-${s.end}`, { start: s.start, end: s.end });
  }

  // Calendar: an explicit Holiday row wins either way; otherwise Sunday is off.
  const holiday = input.holidays.find((h) => h?.type === 'holiday');
  const workingOverride = input.holidays.some((h) => h?.type === 'working');
  const dayOff = holiday
    ? { kind: 'holiday' as const, name: cleanName(holiday.name) || 'Holiday' }
    : input.dayOfWeek === 0 && !workingOverride
      ? { kind: 'weekly-off' as const, name: 'Sunday' }
      : null;

  const teachers = Array.from(people.values())
    .map(({ userIds: _ignored, ...person }) => person)
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));

  return {
    date: input.dateKey,
    dayOfWeek: input.dayOfWeek,
    dayOff,
    slots: Array.from(slotKeys.values()).sort(byStartThenEnd),
    teachers,
    unassignedSessions,
  };
}

// ─── Loading ─────────────────────────────────────────────────────────────────

/** Resolve the `date` query value to a local day, or null when malformed. */
export function resolveAvailabilityDate(raw: unknown): { dateKey: string; start: Date; end: Date } | null {
  const dateKey = raw === undefined || raw === null || raw === '' ? toYMD(new Date()) : String(raw).trim();
  const start = parseDateOnly(dateKey, false);
  const end = parseDateOnly(dateKey, true);
  if (!start || !end) return null;
  return { dateKey, start, end };
}

/**
 * Five scoped queries, independent of headcount. Every query spreads
 * `tenantScope()` — it is a tenant boundary, not a filter (see
 * dailyHoursService for why the schedule routes cannot rely on the plugin's
 * `warn` mode alone).
 */
export async function loadStaffAvailability(options: {
  dateKey: string;
  start: Date;
  end: Date;
  viewerId?: string | null;
}): Promise<StaffAvailability> {
  const User = require('../../models/User').default;
  const Schedule = require('../../models/Schedule').default;
  const Leave = require('../../models/Leave').default;
  const Holiday = require('../../models/Holiday').default;
  const { tenantScope } = require('../../core/tenancy');

  const scope = tenantScope();
  const { dateKey, start, end, viewerId } = options;
  const dayOfWeek = start.getDay();

  const fields =
    'title type subject classLevel batch batches roomNumber startTimeSlot endTimeSlot teacherId teacherName scheduleType effectiveFrom effectiveTo';

  const [users, regular, custom, leaves, holidays] = await Promise.all([
    User.find({ ...scope, role: 'teacher', status: { $nin: ['pending', 'rejected'] } })
      .select('_id name firebaseUid')
      .lean(),
    Schedule.find({ ...scope, scheduleType: 'regular', dayOfWeek, isActive: true }).select(fields).lean(),
    Schedule.find({ ...scope, scheduleType: 'custom', date: { $gte: start, $lte: end }, isActive: true })
      .select(fields)
      .lean(),
    Leave.find({ ...scope, status: 'approved', startDate: { $lte: end }, endDate: { $gte: start } })
      .select('teacherId teacherName leaveType')
      .lean(),
    Holiday.find({ ...scope, date: { $gte: start, $lte: end } }).select('type name').lean(),
  ]);

  // Live views filter weekly rows on `isActive` alone; an explicit validity
  // window, when an admin has set one, is honoured on top of that. `createdAt`
  // is NOT used as a fallback start here: re-uploading the timetable on a
  // Thursday must not blank out the Monday a teacher is looking back at.
  const applies = (doc: any) => {
    if (doc.effectiveFrom && toYMD(doc.effectiveFrom) > dateKey) return false;
    if (doc.effectiveTo && toYMD(doc.effectiveTo) < dateKey) return false;
    return true;
  };

  const assembled = assembleStaffAvailability({
    dateKey,
    dayOfWeek,
    viewerId,
    users,
    schedules: [...regular.filter(applies), ...custom],
    leaves,
    holidays,
  });

  return { ...assembled, generatedAt: new Date().toISOString() };
}
