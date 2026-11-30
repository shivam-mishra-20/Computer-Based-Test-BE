/**
 * Admission calendars — pure, no database.
 *
 * Two calendars, one engine:
 *   test  the Scholarship Admission Test, held every Sunday. Families pick a
 *         date on the website's enquiry form (/enrollnow).
 *   demo  demo classes, Monday to Saturday by default. Families pick a date on
 *         their application form (the personal link), or tell the desk on
 *         WhatsApp and staff book it.
 *
 * Nothing here stores a list of dates. The dates are COMPUTED from a few
 * settings an admin edits on the desk (calendarService), so each list rolls
 * forward on its own as the days pass and nobody has to "add next Sunday".
 * Admins only touch it for exceptions: a date that is cancelled (a holiday),
 * an extra date, the time, which days of the week, or how many dates to show.
 *
 * ── Time zone ───────────────────────────────────────────────────────────────
 * The institute is in India and the server is not (Railway runs on UTC), so
 * "today" and "has it started" are always worked out in IST (UTC+5:30, no
 * daylight saving). Dates travel as plain `YYYY-MM-DD` calendar strings —
 * never as Date objects — so a booking for Sunday stays Sunday in every
 * browser, server and report.
 *
 * ── Booking window ──────────────────────────────────────────────────────────
 * A family can pick a date until the end of the day before it. With
 * `sameDayBooking` they can also pick it on the day itself, until the set
 * time. Staff are never held to that cut-off: a walk-in on Sunday morning can
 * still be booked for that day's test.
 */

import { AgtsValidationError, cleanText } from '../agts/agtsValidation';

export const CALENDAR_KINDS = ['test', 'demo'] as const;
export type CalendarKind = (typeof CALENDAR_KINDS)[number];

export const isCalendarKind = (value: unknown): value is CalendarKind => (CALENDAR_KINDS as readonly unknown[]).includes(value);

export interface CancelledDate {
  date: string;
  reason: string;
}

export interface CalendarSettings {
  /** Off: no date choice is offered to families and staff cannot book. */
  enabled: boolean;
  /** What families and staff see it called. */
  name: string;
  /** Days of the week it runs on, 0 = Sunday … 6 = Saturday. */
  weekdays: number[];
  /** Start / reporting time, `HH:MM` 24-hour IST, or '' when not announced. */
  time: string;
  /** How many of the coming dates to offer. */
  count: number;
  /** Families may book a date on the day itself, until `time`. */
  sameDayBooking: boolean;
  /** One line shown to families with the dates (venue, what to bring). */
  note: string;
  /** Dates that will not happen. */
  cancelled: CancelledDate[];
  /** One-off dates on top of the regular ones. */
  extraDates: string[];
}

export interface DateOption {
  date: string;
  /** "Sunday, 6 December 2026" */
  label: string;
  /** "Sun, 6 Dec" */
  shortLabel: string;
  /** True for a one-off date an admin added. */
  extra: boolean;
}

interface CalendarSpec {
  settingKey: string;
  /** The Lead field a booking on this calendar is stored in. */
  bookingField: 'testBooking' | 'demoBooking';
  defaults: CalendarSettings;
}

const SPECS: Record<CalendarKind, CalendarSpec> = {
  test: {
    settingKey: 'ADMISSION_TEST_SCHEDULE',
    bookingField: 'testBooking',
    defaults: {
      enabled: true,
      name: 'Scholarship Admission Test',
      weekdays: [0],
      time: '',
      count: 6,
      sameDayBooking: false,
      note: '',
      cancelled: [],
      extraDates: [],
    },
  },
  demo: {
    settingKey: 'ADMISSION_DEMO_SCHEDULE',
    bookingField: 'demoBooking',
    defaults: {
      enabled: true,
      name: 'Demo class',
      weekdays: [1, 2, 3, 4, 5, 6],
      time: '',
      count: 12,
      sameDayBooking: false,
      note: '',
      cancelled: [],
      extraDates: [],
    },
  },
};

export const calendarSettingKey = (kind: CalendarKind) => SPECS[kind].settingKey;
export const calendarBookingField = (kind: CalendarKind) => SPECS[kind].bookingField;
export const calendarDefaults = (kind: CalendarKind): CalendarSettings => ({
  ...SPECS[kind].defaults,
  weekdays: [...SPECS[kind].defaults.weekdays],
  cancelled: [],
  extraDates: [],
});

const MAX_COUNT = 30;
const MAX_CANCELLED = 60;
const MAX_EXTRA_DATES = 20;
/** Nothing can be offered, booked or added further out than this. */
const HORIZON_DAYS = 366;

// ── Calendar arithmetic on YYYY-MM-DD strings ───────────────────────────────

const IST_OFFSET_MS = 330 * 60 * 1000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A real calendar date written `YYYY-MM-DD` (rejects 2026-02-30). */
export function isValidYmd(value: unknown): value is string {
  if (typeof value !== 'string' || !YMD.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

const asUtc = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);

export function addDays(ymd: string, days: number): string {
  const d = asUtc(ymd);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const weekdayOf = (ymd: string) => asUtc(ymd).getUTCDay();

/** Today's date and the minutes past midnight, in India. */
export function istNow(now: Date): { today: string; minutes: number } {
  const shifted = new Date(now.getTime() + IST_OFFSET_MS);
  return { today: shifted.toISOString().slice(0, 10), minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() };
}

/** "Sunday, 6 December 2026" — built by hand so every runtime prints the same. */
export function dateLabel(ymd: string): string {
  if (!isValidYmd(ymd)) return '';
  const d = asUtc(ymd);
  return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "Sun, 6 Dec" */
export function shortDateLabel(ymd: string): string {
  if (!isValidYmd(ymd)) return '';
  const d = asUtc(ymd);
  return `${WEEKDAYS[d.getUTCDay()].slice(0, 3)}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`;
}

/** "10:00" → "10:00 AM", "13:30" → "1:30 PM", '' → ''. */
export function timeLabel(time: string): string {
  const match = TIME.exec(time || '');
  if (!match) return '';
  const hours = Number(match[1]);
  return `${hours % 12 || 12}:${match[2]} ${hours >= 12 ? 'PM' : 'AM'}`;
}

/** [0] → "every Sunday"; [1..6] → "Monday to Saturday"; [1,3,5] → "Monday, Wednesday and Friday". */
export function weekdaysText(weekdays: number[]): string {
  const days = [...new Set(weekdays)].filter((d) => d >= 0 && d <= 6).sort((a, b) => a - b);
  if (!days.length) return '';
  if (days.length === 7) return 'every day';
  if (days.length === 1) return `every ${WEEKDAYS[days[0]]}`;
  const contiguous = days.every((d, i) => i === 0 || d === days[i - 1] + 1);
  if (contiguous && days.length >= 3) return `${WEEKDAYS[days[0]]} to ${WEEKDAYS[days[days.length - 1]]}`;
  const names = days.map((d) => WEEKDAYS[d]);
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const minutesOf = (time: string) => {
  const match = TIME.exec(time || '');
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

// ── Settings ────────────────────────────────────────────────────────────────

type Errors = Record<string, string>;

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function readInt(value: unknown, min: number, max: number): number | null {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : NaN;
}

function readDateList(value: unknown, field: string, max: number, today: string, horizon: string, errors: Errors): string[] {
  if (!Array.isArray(value)) {
    errors[field] = 'Must be a list of dates';
    return [];
  }
  if (value.length > max) errors[field] = `At most ${max} dates`;
  const out = new Set<string>();
  value.slice(0, max).forEach((entry, index) => {
    const date = cleanText(entry, 10);
    if (!isValidYmd(date)) errors[`${field}.${index}`] = 'Pick a real date';
    else if (date > horizon) errors[`${field}.${index}`] = 'Pick a date within the next year';
    else if (date >= today) out.add(date);
  });
  return [...out].sort();
}

/**
 * Read a calendar's settings from anywhere — an admin's request or the stored
 * value — and return a complete, safe object. Missing fields fall back to the
 * calendar's defaults; fields that are present but wrong are reported in
 * `errors` (when given) and also fall back, so a damaged stored value can
 * never break a family's form. Dates already in the past are dropped.
 */
export function readCalendar(kind: CalendarKind, value: unknown, errors: Errors = {}, now = new Date()): CalendarSettings {
  const src = asObject(value);
  const out = calendarDefaults(kind);
  const { today } = istNow(now);
  const horizon = addDays(today, HORIZON_DAYS);

  if (src.enabled !== undefined) {
    if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
    else errors.enabled = 'Choose on or off';
  }

  if (src.name !== undefined) {
    const name = cleanText(src.name, 60);
    if (name.length >= 3) out.name = name;
    else errors.name = 'Give it a name (3 to 60 characters)';
  }

  if (src.weekdays !== undefined) {
    const list = Array.isArray(src.weekdays) ? src.weekdays.map(Number) : [];
    const days = [...new Set(list)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
    if (!Array.isArray(src.weekdays) || days.length !== list.length || !days.length) errors.weekdays = 'Choose at least one day of the week';
    else out.weekdays = days;
  }

  if (src.time !== undefined && src.time !== null) {
    const time = cleanText(src.time, 5);
    if (!time || TIME.test(time)) out.time = time;
    else errors.time = 'Enter the time as HH:MM, e.g. 10:00';
  }

  const count = readInt(src.count, 1, MAX_COUNT);
  if (count !== null) {
    if (Number.isNaN(count)) errors.count = `Show between 1 and ${MAX_COUNT} dates`;
    else out.count = count;
  }

  if (src.sameDayBooking !== undefined) {
    if (typeof src.sameDayBooking === 'boolean') out.sameDayBooking = src.sameDayBooking;
    else errors.sameDayBooking = 'Choose yes or no';
  }

  if (src.note !== undefined) out.note = cleanText(src.note, 200);

  if (src.cancelled !== undefined) {
    if (!Array.isArray(src.cancelled)) errors.cancelled = 'Cancelled dates must be a list';
    else {
      if (src.cancelled.length > MAX_CANCELLED) errors.cancelled = `At most ${MAX_CANCELLED} cancelled dates`;
      const seen = new Set<string>();
      src.cancelled.slice(0, MAX_CANCELLED).forEach((entry, index) => {
        const row = asObject(entry);
        const date = cleanText(row.date, 10);
        if (!isValidYmd(date)) errors[`cancelled.${index}`] = 'Pick a real date';
        else if (date > horizon) errors[`cancelled.${index}`] = 'Pick a date within the next year';
        else if (date >= today && !seen.has(date)) {
          seen.add(date);
          out.cancelled.push({ date, reason: cleanText(row.reason, 80) });
        }
      });
      out.cancelled.sort((a, b) => a.date.localeCompare(b.date));
    }
  }

  if (src.extraDates !== undefined) out.extraDates = readDateList(src.extraDates, 'extraDates', MAX_EXTRA_DATES, today, horizon, errors);

  return out;
}

/** An admin's save: the same reading, but any problem refuses the whole save. */
export function parseCalendar(kind: CalendarKind, body: unknown, now = new Date()): CalendarSettings {
  const errors: Errors = {};
  const settings = readCalendar(kind, body, errors, now);
  if (Object.keys(errors).length) throw new AgtsValidationError(errors);
  return settings;
}

// ── The dates on offer ──────────────────────────────────────────────────────

/**
 * The dates a family can choose now, earliest first: the next `count` regular
 * dates (on the chosen weekdays) that are neither cancelled nor past the
 * booking cut-off, plus any one-off dates still ahead. `staff` lifts the
 * cut-off for today (the desk can book a walk-in on the day itself).
 */
export function upcomingDates(settings: CalendarSettings, now = new Date(), { staff = false }: { staff?: boolean } = {}): DateOption[] {
  if (!settings.enabled) return [];
  const { today, minutes } = istNow(now);
  const startsAt = minutesOf(settings.time) ?? 24 * 60;
  const bookable = (date: string) => {
    if (date < today) return false;
    if (date > today) return true;
    return staff || (settings.sameDayBooking && minutes < startsAt);
  };
  const cancelled = new Set(settings.cancelled.map((c) => c.date));
  const weekdays = new Set(settings.weekdays);
  const chosen = new Map<string, boolean>();
  const count = Math.min(Math.max(1, settings.count), MAX_COUNT);

  // Bounded: a year of days, however many are cancelled.
  for (let i = 0, found = 0, date = today; i <= HORIZON_DAYS && found < count; i += 1, date = addDays(date, 1)) {
    if (!weekdays.has(weekdayOf(date)) || cancelled.has(date) || !bookable(date)) continue;
    chosen.set(date, false);
    found += 1;
  }

  const horizon = addDays(today, HORIZON_DAYS);
  for (const extra of settings.extraDates) {
    if (!isValidYmd(extra) || extra > horizon || cancelled.has(extra) || chosen.has(extra) || !bookable(extra)) continue;
    chosen.set(extra, true);
  }

  return [...chosen.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([d, extra]) => ({ date: d, label: dateLabel(d), shortLabel: shortDateLabel(d), extra }));
}

export function isOfferedDate(date: string, settings: CalendarSettings, now = new Date(), options: { staff?: boolean } = {}): boolean {
  return isValidYmd(date) && upcomingDates(settings, now, options).some((d) => d.date === date);
}

/** A date a form sent: '' when none was chosen (or "later"), else a real `YYYY-MM-DD`. */
export function readCalendarDate(value: unknown, errors: Errors, field: string): string {
  const raw = cleanText(value, 10);
  if (!raw || raw === 'later') return '';
  if (!isValidYmd(raw)) {
    errors[field] = 'Choose a date from the list';
    return '';
  }
  return raw;
}

/** What a family's form needs — dates and wording only, never bookings. */
export function publicCalendar(settings: CalendarSettings, now = new Date()) {
  const dates = upcomingDates(settings, now).map(({ date, label, shortLabel }) => ({ date, label, shortLabel }));
  return {
    enabled: settings.enabled && dates.length > 0,
    name: settings.name,
    days: weekdaysText(settings.weekdays),
    time: settings.time,
    timeLabel: timeLabel(settings.time),
    note: settings.note,
    dates,
  };
}

/** What the desk keeps in memory: enough to book and to write a message. */
export function calendarSummary(settings: CalendarSettings, now = new Date()) {
  return {
    enabled: settings.enabled,
    name: settings.name,
    days: weekdaysText(settings.weekdays),
    time: settings.time,
    timeLabel: timeLabel(settings.time),
    note: settings.note,
    dates: upcomingDates(settings, now, { staff: true }),
  };
}
