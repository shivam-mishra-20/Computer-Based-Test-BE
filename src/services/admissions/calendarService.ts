/**
 * Admission calendars — storage and the admin's view (services/admissions/calendar).
 *
 * Each calendar's settings live in the existing per-organization `AppSetting`
 * key/value store under its own key, so this needs no new collection and no
 * index build: `AppSetting` is already unique per `{orgId, key}`. An
 * organization that never saved anything gets the calendar's defaults (test:
 * every Sunday, the next six; demo: Monday to Saturday, the next twelve).
 *
 * Bookings themselves are on the family's lead (`Lead.testBooking` /
 * `Lead.demoBooking`), so moving or cancelling a date never loses who had
 * booked it: the admin view lists a cancelled date with its bookings until
 * those families are moved.
 */

import AppSetting from '../../models/AppSetting';
import Lead from '../../models/Lead';
import { requireTenantScope } from '../../core/tenancy';
import { logAudit } from '../../utils/logger';
import type { Actor } from '../agts/leadService';
import {
  CALENDAR_KINDS,
  calendarBookingField,
  calendarDefaults,
  calendarSettingKey,
  calendarSummary,
  dateLabel,
  istNow,
  publicCalendar,
  readCalendar,
  shortDateLabel,
  timeLabel,
  upcomingDates,
  weekdaysText,
  type CalendarKind,
  type CalendarSettings,
} from './calendar';

/** The organization's settings for one calendar, or its defaults. Never throws on a damaged stored value. */
export async function getCalendar(kind: CalendarKind, now = new Date()): Promise<CalendarSettings> {
  const row = await AppSetting.findOne({ ...requireTenantScope(`admissions:calendar:${kind}`), key: calendarSettingKey(kind) })
    .select('value')
    .lean();
  return row ? readCalendar(kind, (row as { value?: unknown }).value, {}, now) : calendarDefaults(kind);
}

/** For a family's form. */
export async function getPublicCalendar(kind: CalendarKind, now = new Date()) {
  return publicCalendar(await getCalendar(kind, now), now);
}

/** Both calendars as the desk keeps them (meta). One failing never hides the other. */
export async function calendarSummaries(now = new Date()) {
  const out: Partial<Record<CalendarKind, ReturnType<typeof calendarSummary> | null>> = {};
  for (const kind of CALENDAR_KINDS) {
    out[kind] = await getCalendar(kind, now)
      .then((settings) => calendarSummary(settings, now))
      .catch((err) => {
        console.error(`[admissions] ${kind} calendar unavailable:`, (err as Error)?.message);
        return null;
      });
  }
  return out;
}

/**
 * What the desk's calendar screen shows: the settings, the dates on offer
 * with how many families booked each, cancelled dates that still have
 * bookings, and booked dates no longer offered for any other reason (the days
 * changed, an extra date was removed) — so no family is lost.
 */
export async function calendarView(kind: CalendarKind, now = new Date()) {
  const settings = await getCalendar(kind, now);
  const { today } = istNow(now);
  const offered = upcomingDates(settings, now, { staff: true });
  const field = `${calendarBookingField(kind)}.date`;

  // Every booking from today on, per date (string dates sort as calendar dates).
  const rows = await Lead.aggregate([
    { $match: { ...requireTenantScope(`admissions:calendar-bookings:${kind}`), [field]: { $gte: today } } },
    { $group: { _id: `$${field}`, n: { $sum: 1 } } },
    { $sort: { _id: 1 } },
    { $limit: 400 },
  ]);
  const booked = new Map((rows as Array<{ _id: string; n: number }>).map((r) => [r._id, r.n]));
  const offeredSet = new Set(offered.map((d) => d.date));
  const cancelledSet = new Set(settings.cancelled.map((c) => c.date));
  const withLabels = (date: string) => ({ date, label: dateLabel(date), shortLabel: shortDateLabel(date) });

  return {
    kind,
    settings,
    days: weekdaysText(settings.weekdays),
    timeLabel: timeLabel(settings.time),
    dates: offered.map((d) => ({ ...d, booked: booked.get(d.date) || 0 })),
    cancelled: settings.cancelled.map((c) => ({ ...c, ...withLabels(c.date), booked: booked.get(c.date) || 0 })),
    // Booked, still ahead, but neither offered nor cancelled.
    unscheduled: [...booked.entries()]
      .filter(([date]) => !offeredSet.has(date) && !cancelledSet.has(date))
      .map(([date, n]) => ({ ...withLabels(date), booked: n })),
  };
}

export async function saveCalendar(kind: CalendarKind, settings: CalendarSettings, actor: Actor, now = new Date()) {
  await AppSetting.findOneAndUpdate(
    { ...requireTenantScope(`admissions:calendar-save:${kind}`), key: calendarSettingKey(kind) },
    {
      $set: {
        value: settings,
        description: `Admissions desk calendar: ${settings.name}`,
        updatedBy: String(actor.name || actor.id || '').slice(0, 80),
      },
    },
    { upsert: true, setDefaultsOnInsert: true, runValidators: true },
  );
  await logAudit(actor.id, `admissions.calendar.${kind}.save`, calendarSettingKey(kind), {
    enabled: settings.enabled,
    weekdays: settings.weekdays.join(','),
    count: settings.count,
    cancelled: settings.cancelled.length,
    extraDates: settings.extraDates.length,
  });
  return calendarView(kind, now);
}
