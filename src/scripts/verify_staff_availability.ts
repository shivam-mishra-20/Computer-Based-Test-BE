/**
 * Regression checks for the Staffroom (staff availability) assembly.
 *
 *     npm run verify:staff-availability
 *
 * No database and no framework — the rules in
 * `services/schedule/staffAvailability.ts` are pinned against hand-built rows:
 * identity across ObjectId / Firebase UID / name, one row per person, combined
 * sessions collapsing, TBA rows never attributed, leave, and the calendar.
 */
import {
  assembleStaffAvailability,
  mergeCombinedSessions,
  resolveAvailabilityDate,
} from '../services/schedule/staffAvailability';

let failures = 0;
function check(name: string, actual: any, expected: any) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures += 1;
    console.log(`FAIL  ${name}\n      expected ${e}\n      actual   ${a}`);
  } else {
    console.log(`ok    ${name}`);
  }
}

// ── Fixtures ────────────────────────────────────────────────────────────────
const ARCHIT_MONGO = '64b000000000000000000001';
const ARCHIT_SYNCED = '64b000000000000000000002'; // Firebase-synced duplicate
const PRIYA = '64b000000000000000000003';
const RAHUL = '64b000000000000000000004';

const users = [
  { _id: ARCHIT_MONGO, name: 'Archit Jain' },
  { _id: ARCHIT_SYNCED, name: 'Archit  Jain', firebaseUid: 'fbArchitUid0000000000001' },
  { _id: PRIYA, name: 'Priya Shah', firebaseUid: 'fbPriyaUid00000000000002' },
  { _id: RAHUL, name: 'Rahul Verma' },
];

const row = (over: any) => ({
  scheduleType: 'regular',
  type: 'class',
  subject: 'Physics',
  classLevel: '11',
  batch: '',
  batches: [],
  roomNumber: 3,
  startTimeSlot: '10:30',
  endTimeSlot: '11:30',
  ...over,
});

const schedules = [
  // Archit by ObjectId, and a combined session: two batches, same room/time.
  row({ teacherId: ARCHIT_MONGO, teacherName: 'Archit Jain', batches: ['A'] }),
  row({ teacherId: ARCHIT_MONGO, teacherName: 'Archit Jain', batches: ['B'] }),
  // Archit again via the synced account's Firebase UID — same person.
  row({ teacherId: 'fbArchitUid0000000000001', startTimeSlot: '15:30', endTimeSlot: '16:30', subject: 'Maths' }),
  // Priya stored by NAME in teacherId (pre-picker rows), lower-cased.
  row({ teacherId: 'priya shah', startTimeSlot: '11:30', endTimeSlot: '12:30', subject: 'Chemistry', classLevel: 'Class 12', batch: 'Advance' }),
  // Priya: a genuine clash with a DIFFERENT class at the same time stays apart.
  row({ teacherId: PRIYA, startTimeSlot: '11:30', endTimeSlot: '12:30', subject: 'Chemistry', classLevel: '9', roomNumber: 5 }),
  // A visiting teacher who is not on the roster, named only.
  row({ teacherId: '', teacherName: 'Guest Faculty', startTimeSlot: '17:30', endTimeSlot: '18:30', subject: 'Biology' }),
  // TBA rows and holiday markers occupy nobody.
  row({ teacherId: '', teacherName: 'TBA', startTimeSlot: '12:30', endTimeSlot: '13:30' }),
  row({ teacherId: 'zzUnknownFirebaseUid00000', startTimeSlot: '12:30', endTimeSlot: '13:30' }),
  row({ teacherId: RAHUL, type: 'holiday', subject: 'Holiday' }),
  // A dated special session with a missing end → one-hour block.
  row({ teacherId: RAHUL, scheduleType: 'custom', startTimeSlot: '9:00', endTimeSlot: '', subject: 'Doubt class' }),
];

const leaves = [{ teacherId: 'fbPriyaUid00000000000002', teacherName: 'Priya Shah', leaveType: 'half_day' }];

const result = assembleStaffAvailability({
  dateKey: '2026-11-23',
  dayOfWeek: 1,
  viewerId: ARCHIT_SYNCED,
  users,
  schedules,
  leaves,
  holidays: [],
});

const byName = (name: string) => result.teachers.find((t) => t.name === name);

// ── Identity + one row per person ───────────────────────────────────────────
check('people listed once each', result.teachers.map((t) => t.name), [
  'Archit Jain',
  'Guest Faculty',
  'Priya Shah',
  'Rahul Verma',
]);
check('duplicate accounts merge, viewer marked as "me"', byName('Archit Jain')?.isMe, true);
check(
  'Archit: combined session collapses, Firebase-UID row joins',
  byName('Archit Jain')?.sessions.map((s) => `${s.start}-${s.end} ${s.subject} [${s.batches.join(',')}]`),
  ['10:30-11:30 Physics [A,B]', '15:30-16:30 Maths []']
);
check(
  'Priya: name-in-teacherId resolves; a real clash stays two sessions',
  byName('Priya Shah')?.sessions.map((s) => `${s.start} ${s.classLevel} r${s.room}`),
  ['11:30 12 r3', '11:30 9 r5']
);
check('"Class 12" is shown as 12', byName('Priya Shah')?.sessions[0].classLevel, '12');
check('off-roster named teacher still appears', byName('Guest Faculty')?.sessions.length, 1);
check('TBA + unresolvable id are counted, not attributed', result.unassignedSessions, 2);
check(
  'holiday marker ignored; missing end becomes one hour',
  byName('Rahul Verma')?.sessions.map((s) => `${s.start}-${s.end} ${s.special}`),
  ['09:00-10:00 true']
);

// ── Leave ───────────────────────────────────────────────────────────────────
check('half-day leave flags, does not mark absent', [byName('Priya Shah')?.halfDay, byName('Priya Shah')?.onLeave], [true, false]);

// ── Columns ─────────────────────────────────────────────────────────────────
check('slots are the distinct windows, ordered', result.slots.map((s) => `${s.start}-${s.end}`), [
  '09:00-10:00',
  '10:30-11:30',
  '11:30-12:30',
  '15:30-16:30',
  '17:30-18:30',
]);

// ── Calendar ────────────────────────────────────────────────────────────────
const sunday = assembleStaffAvailability({ dateKey: '2026-11-22', dayOfWeek: 0, users, schedules: [], leaves: [], holidays: [] });
check('Sunday is a weekly off by default', sunday.dayOff, { kind: 'weekly-off', name: 'Sunday' });
const workingSunday = assembleStaffAvailability({
  dateKey: '2026-11-22', dayOfWeek: 0, users, schedules: [], leaves: [], holidays: [{ type: 'working', name: 'Extra class day' }],
});
check('a "working" override reopens Sunday', workingSunday.dayOff, null);
const diwali = assembleStaffAvailability({
  dateKey: '2026-11-09', dayOfWeek: 1, users, schedules: [], leaves: [], holidays: [{ type: 'holiday', name: 'Diwali' }],
});
check('a holiday row names the day off', diwali.dayOff, { kind: 'holiday', name: 'Diwali' });
check('no classes → no columns, everyone listed', [diwali.slots.length, diwali.teachers.length], [0, 3]);

// ── Merge + dates ───────────────────────────────────────────────────────────
check(
  'merge keeps distinct subjects apart',
  mergeCombinedSessions([
    { start: '10:30', end: '11:30', subject: 'Physics', classLevel: '11', batches: ['A'], room: 3, kind: 'class', special: false },
    { start: '10:30', end: '11:30', subject: 'Maths', classLevel: '11', batches: ['B'], room: 3, kind: 'class', special: false },
  ]).length,
  2
);
check('date accepts YYYY-MM-DD', resolveAvailabilityDate('2026-11-23')?.dateKey, '2026-11-23');
check('date rejects junk', resolveAvailabilityDate('23/11/2026'), null);
check('date rejects impossible days', resolveAvailabilityDate('2026-02-30'), null);
check('missing date means today', typeof resolveAvailabilityDate(undefined)?.dateKey, 'string');

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll staff availability checks passed');
