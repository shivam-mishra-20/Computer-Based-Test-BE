/**
 * Admissions pure-logic checks — input validation, identifiers, seat
 * arithmetic and the staff-facing lead view.
 * No database, no network: `npm run safety:admissions-logic`.
 */

import {
  AdmissionValidationError,
  REGISTRATION_ID_PATTERN,
  currentAdmissionSession,
  generatePassword,
  generateRegistrationId,
  hashToken,
  isValidSession,
  newApplicationToken,
  parseApplicationToken,
  parseDocumentKind,
  parseEnrolment,
  parseOffer,
  parseOwner,
  parseRegistrationId,
  parseSeatRows,
  parseCalendarDateChange,
  seatHoldDays,
  seatKey,
  seatsLeft,
  validateApplication,
  validateEnquiry,
  validateStaffEnquiry,
} from '../../src/services/admissions/admissionValidation';
import {
  calendarDefaults,
  dateLabel,
  isOfferedDate,
  isValidYmd,
  istNow,
  parseCalendar,
  publicCalendar,
  readCalendar,
  shortDateLabel,
  timeLabel,
  upcomingDates,
  weekdayOf,
  weekdaysText,
} from '../../src/services/admissions/calendar';
import { alertText, enquirySourceLabel } from '../../src/services/admissions/admissionAlerts';
import { parseContactPurpose, parseLeadListQuery } from '../../src/services/agts/agtsValidation';
import { staffLeadView } from '../../src/services/agts/leadService';
import { isLegacyFamilyIndexError, pickChildLead, sameChild, studentKeyOf } from '../../src/services/agts/childIdentity';
import { Checks } from './e2eHarness';

const t = new Checks();

const refused = (fn: () => unknown): Record<string, string> | null => {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof AdmissionValidationError ? err.errors : { unexpected: String(err) };
  }
};

// ── Session ─────────────────────────────────────────────────────────────────
{
  t.check('session default is 2027-28', currentAdmissionSession({}) === '2027-28');
  t.check('session override is read', currentAdmissionSession({ ADMISSION_SESSION: '2028-29' }) === '2028-29');
  t.check('a malformed override falls back', currentAdmissionSession({ ADMISSION_SESSION: '2028-30' }) === '2027-28');
  t.check('sessions must be consecutive years', isValidSession('2027-28') && !isValidSession('2027-29') && !isValidSession('27-28'));
  t.check('seat hold defaults to 7 days', seatHoldDays({}) === 7 && seatHoldDays({ ADMISSION_SEAT_HOLD_DAYS: '14' }) === 14 && seatHoldDays({ ADMISSION_SEAT_HOLD_DAYS: '400' }) === 7);
}

// ── Enquiry ─────────────────────────────────────────────────────────────────
const enquiry = {
  studentName: 'Aarav Shah',
  classLevel: 10,
  guardianName: 'Neha Shah',
  phone: '+91 98765 43210',
  email: 'NEHA@Example.com',
  board: 'icse',
  school: 'Navrachana',
  message: 'Evening batch?',
  source: 'home',
  consent: true,
};
{
  const ok = validateEnquiry(enquiry);
  t.check('enquiry: phone normalised to 10 digits', ok.phoneNormalized === '9876543210');
  t.check('enquiry: board matched case-insensitively, ICSE accepted', ok.board === 'ICSE');
  t.check('enquiry: email lower-cased', ok.email === 'neha@example.com');
  t.check('enquiry: source kept', ok.source === 'home');
  t.check('enquiry: stream empty below Class 11', ok.stream === '');
  t.check('enquiry: unknown source becomes "other"', validateEnquiry({ ...enquiry, source: 'evil' }).source === 'other');

  const tamper = validateEnquiry({ ...enquiry, status: 'enrolled', orgId: 'x', owner: 'me', registrationId: 'AG-2027-C10-00000001' }) as any;
  t.check('enquiry: status / orgId / owner / registrationId ignored', !('status' in tamper) && !('orgId' in tamper) && !('owner' in tamper) && !('registrationId' in tamper));

  t.check('enquiry: consent must be boolean true', refused(() => validateEnquiry({ ...enquiry, consent: 'true' }))?.consent !== undefined);
  // Class 6 admissions open since commit "6th class added" (2026-12-02).
  t.check('enquiry: Class 6 accepted, Class 5 refused', validateEnquiry({ ...enquiry, classLevel: 6 }).classLevel === 6 && refused(() => validateEnquiry({ ...enquiry, classLevel: 5 }))?.classLevel !== undefined);
  t.check('enquiry: Class 11 needs a stream', refused(() => validateEnquiry({ ...enquiry, classLevel: 11 }))?.stream !== undefined);
  t.check('enquiry: Class 11 Science accepted', validateEnquiry({ ...enquiry, classLevel: 11, stream: 'science' }).stream === 'Science');
  t.check('enquiry: landline-style number refused', refused(() => validateEnquiry({ ...enquiry, phone: '0265 123456' }))?.phone !== undefined);
  t.check('enquiry: board outside the list refused', refused(() => validateEnquiry({ ...enquiry, board: 'Hogwarts' }))?.board !== undefined);
  t.check('enquiry: message capped at 500', validateEnquiry({ ...enquiry, message: 'x'.repeat(900) }).message.length === 500);
  t.check('enquiry: digits in a name refused', refused(() => validateEnquiry({ ...enquiry, studentName: 'R2D2' }))?.studentName !== undefined);
}

// ── Application ─────────────────────────────────────────────────────────────
const now = new Date('2026-11-01T10:00:00Z');
const application = {
  classLevel: 11,
  stream: 'Commerce',
  student: {
    name: 'Aarav Shah',
    dateOfBirth: '2011-05-14',
    currentClass: '10',
    school: 'Navrachana',
    board: 'CBSE',
    previousPercentage: '88.5%',
    marks: { maths: { obtained: '92', outOf: '100' }, english: { obtained: '', outOf: '' } },
  },
  primary: { relation: 'Mother', name: 'Neha Shah', phone: '9876543210', occupation: 'homemaker', email: 'neha@example.com' },
  secondary: { relation: '', name: '', phone: '' },
  address: { line: '12 Alkapuri', city: 'Vadodara', pincode: '390007' },
  consent: true,
};
{
  const ok = validateApplication(application, now);
  t.check('application: Homemaker accepted for the primary contact', ok.data.primary.occupation === 'Homemaker');
  t.check('application: mother as the only contact is enough', ok.data.primary.relation === 'Mother' && ok.data.secondary === null);
  t.check('application: percentage parsed from "88.5%"', ok.data.student.previousPercentage === 88.5);
  t.check('application: marks are numbers', ok.data.student.marks?.maths?.obtained === 92 && ok.data.student.marks?.maths?.outOf === 100);
  t.check('application: an empty subject is left out', ok.data.student.marks?.english === undefined);
  t.check('application: date of birth parsed', ok.data.student.dateOfBirth?.toISOString().slice(0, 10) === '2011-05-14');
  t.check('application: stream kept for Class 11', ok.stream === 'Commerce');

  const marksOver = refused(() => validateApplication({ ...application, student: { ...application.student, marks: { maths: { obtained: 120, outOf: 100 } } } }, now));
  t.check('application: marks above the total refused', marksOver?.['student.marks.maths'] !== undefined);
  const halfMark = refused(() => validateApplication({ ...application, student: { ...application.student, marks: { science: { obtained: 50 } } } }, now));
  t.check('application: marks without a total refused', halfMark?.['student.marks.science'] !== undefined);
  const baby = refused(() => validateApplication({ ...application, student: { ...application.student, dateOfBirth: '2024-01-01' } }, now));
  t.check('application: implausible date of birth refused', baby?.['student.dateOfBirth'] !== undefined);
  const feb30 = refused(() => validateApplication({ ...application, student: { ...application.student, dateOfBirth: '2011-02-30' } }, now));
  t.check('application: impossible date refused', feb30?.['student.dateOfBirth'] !== undefined);
  const noBoard = refused(() => validateApplication({ ...application, student: { ...application.student, board: '' } }, now));
  t.check('application: board required', noBoard?.['student.board'] !== undefined);
  const pin = refused(() => validateApplication({ ...application, address: { ...application.address, pincode: '12345' } }, now));
  t.check('application: 5-digit PIN refused', pin?.['address.pincode'] !== undefined);
  const half = refused(() => validateApplication({ ...application, secondary: { phone: '9876501234' } }, now));
  t.check('application: a half-filled second parent needs relation and name', half?.['secondary.relation'] !== undefined && half?.['secondary.name'] !== undefined);
  const noConsent = refused(() => validateApplication({ ...application, consent: undefined }, now));
  t.check('application: consent required', noConsent?.consent !== undefined);
  const everything = refused(() => validateApplication({}, now)) || {};
  t.check(
    'application: an empty body names every required field at once',
    ['classLevel', 'student.name', 'student.dateOfBirth', 'student.school', 'student.board', 'primary.relation', 'primary.name', 'primary.phone', 'primary.occupation', 'address.line', 'address.city', 'consent'].every((k) => k in everything),
  );
}

// ── Staff inputs ────────────────────────────────────────────────────────────
{
  const offer = parseOffer({ classLevel: 12, stream: 'Science', batch: 'Morning', holdDays: '10' });
  t.check('offer: parsed', offer.classLevel === 12 && offer.stream === 'Science' && offer.holdDays === 10 && !offer.overrideCapacity);
  t.check('offer: hold defaults from env', parseOffer({ classLevel: 9 }, { ADMISSION_SEAT_HOLD_DAYS: '5' }).holdDays === 5);
  t.check('offer: override only on boolean true', parseOffer({ classLevel: 9, overrideCapacity: 'yes' }).overrideCapacity === false);
  t.check('offer: 90-day hold refused', refused(() => parseOffer({ classLevel: 9, holdDays: 90 }))?.holdDays !== undefined);

  const enrol = parseEnrolment({ amount: '45000', mode: 'UPI', receiptNo: 'R-12' }, now);
  t.check('enrolment: amount and mode parsed', enrol.amount === 45000 && enrol.mode === 'upi' && enrol.account === null);
  t.check('enrolment: future payment refused', refused(() => parseEnrolment({ mode: 'cash', paidAt: '2027-01-01' }, now))?.paidAt !== undefined);
  t.check('enrolment: unknown mode refused', refused(() => parseEnrolment({ mode: 'crypto' }, now))?.mode !== undefined);
  const acct = refused(() => parseEnrolment({ mode: 'cash', account: { create: true, email: 'bad', empCode: '' } }, now));
  t.check('enrolment: a login needs a valid email and a roll number', acct?.['account.email'] !== undefined && acct?.['account.empCode'] !== undefined);
  const withAcct = parseEnrolment({ mode: 'cash', account: { create: true, email: 'A@B.in', empCode: 'AG27-101', batch: 'Alpha' } }, now);
  t.check('enrolment: login fields parsed, empty password left for generation', withAcct.account?.email === 'a@b.in' && withAcct.account?.empCode === 'AG27-101' && withAcct.account?.password === '');

  const seats = parseSeatRows({ session: '2027-28', rows: [{ classLevel: 10, capacity: 40 }, { classLevel: 11, stream: 'Science', capacity: '30' }] });
  t.check('seats: parsed', seats.rows.length === 2 && seats.rows[1].capacity === 30 && seats.rows[0].stream === '');
  t.check('seats: a duplicate class refused', refused(() => parseSeatRows({ session: '2027-28', rows: [{ classLevel: 10, capacity: 1 }, { classLevel: 10, capacity: 2 }] }))?.['rows.1'] !== undefined);
  t.check('seats: Class 12 without stream refused', refused(() => parseSeatRows({ session: '2027-28', rows: [{ classLevel: 12, capacity: 5 }] }))?.['rows.0.stream'] !== undefined);
  t.check('seats: bad session refused', refused(() => parseSeatRows({ session: 'next year', rows: [] }))?.session !== undefined);

  t.check('owner: me / none / id accepted', parseOwner('me') === 'me' && parseOwner('none') === 'none' && parseOwner('a'.repeat(24)) === 'a'.repeat(24));
  t.check('owner: anything else refused', refused(() => parseOwner('$ne'))?.owner !== undefined);
  t.check('document kind allow-list', parseDocumentKind('Report_Card') === 'report_card' && refused(() => parseDocumentKind('exe'))?.kind !== undefined);

  const list = parseLeadListQuery({ channel: 'enquiry', session: '2027-28', admissionClass: '11', stream: 'Commerce', owner: 'none' });
  t.check('list query: admissions filters parsed', list.channel === 'enquiry' && list.session === '2027-28' && list.admissionClass === 11 && list.stream === 'Commerce' && list.owner === 'none');
  t.check('list query: no channel stays AGTS-only by default (undefined)', parseLeadListQuery({}).channel === undefined);
  t.check('list query: bad owner dropped', parseLeadListQuery({ owner: '{"$gt":""}' }).owner === undefined);

  const stage = parseLeadListQuery({ status: 'contacted, counselling,nope,contacted' });
  t.check('list query: a stage is several statuses, junk and repeats dropped', stage.status === undefined && stage.statuses?.join() === 'contacted,counselling');
  t.check('list query: one status stays a single status', parseLeadListQuery({ status: 'offered' }).status === 'offered' && !parseLeadListQuery({ status: 'offered' }).statuses);
  t.check('list query: only junk statuses means no status filter', !parseLeadListQuery({ status: 'x,$ne' }).status && !parseLeadListQuery({ status: 'x,$ne' }).statuses);
  t.check('list query: name sort accepted', parseLeadListQuery({ sort: 'name' }).sort === 'name' && parseLeadListQuery({ sort: 'zzz' }).sort === 'recent');
  t.check('contact purpose is trimmed text, capped', parseContactPurpose('  Admission confirmed ') === 'Admission confirmed' && parseContactPurpose('x'.repeat(200)).length === 60 && parseContactPurpose(undefined) === '');
}

// ── Identifiers ─────────────────────────────────────────────────────────────
{
  const id = generateRegistrationId('2027-28', 9, () => 42);
  t.check('registration ID shape matches the fee page', id === 'AG-2027-C09-00000042' && REGISTRATION_ID_PATTERN.test(id));
  t.check('registration ID parse upper-cases and rejects junk', parseRegistrationId('ag-2027-c09-00000042') === id && parseRegistrationId('AG-2027-C09-42') === '');
  const token = newApplicationToken();
  t.check('application token is 32 URL-safe characters', parseApplicationToken(token) === token);
  t.check('a token is stored as its sha256', hashToken(token).length === 64 && hashToken(token) !== token);
  t.check('a malformed token is refused', parseApplicationToken('../../etc') === '' && parseApplicationToken(`${token}x`) === '');
  const pw = generatePassword();
  t.check('generated password is long and mixed', pw.length >= 12 && /[A-Z]/.test(pw) && /[a-z]/.test(pw) && /\d/.test(pw));
}

// ── Seats and alerts ────────────────────────────────────────────────────────
{
  t.check('seats left = capacity − enrolled − held', seatsLeft(40, 30, 6) === 4);
  t.check('seats left never negative', seatsLeft(10, 9, 5) === 0);
  t.check('seat key ignores stream below 11', seatKey(10, 'Science') === '10|' && seatKey(11, 'Science') === '11|Science');

  const text = alertText('enquiry', { _id: 'x', student: { name: 'Aarav Shah' }, admission: { classLevel: 11, stream: 'Science' } }, enquirySourceLabel('home'));
  t.check('alert names first name and class only', text.body.startsWith('Aarav, Class 11 Science') && !text.body.includes('Shah'));
  t.check('alert source label', text.body.includes('home page'));
}

// ── Staff view hides the link credential ───────────────────────────────────
{
  const view = staffLeadView({ application: { tokenHash: 'f'.repeat(64), tokenExpiresAt: new Date(Date.now() + 86_400_000), documents: [] } });
  t.check('staff view drops tokenHash', !('tokenHash' in view.application));
  t.check('staff view says whether the link is live', view.application.linkActive === true);
  const expired = staffLeadView({ application: { tokenHash: 'f'.repeat(64), tokenExpiresAt: new Date(0), documents: [] } });
  t.check('staff view: an expired link is not live', expired.application.linkActive === false);
}

// ── Admission calendars: Sunday test + demo classes (worked out in IST) ─────
{
  const sched = (over: Record<string, unknown> = {}) => readCalendar('test', { ...calendarDefaults('test'), ...over }, {}, MONDAY);
  const demo = (over: Record<string, unknown> = {}) => readCalendar('demo', { ...calendarDefaults('demo'), ...over }, {}, MONDAY);
  const dates = (s = sched(), now = MONDAY, staff = false) => upcomingDates(s, now, { staff }).map((d) => d.date);
  // Monday 30 Nov 2026, 15:30 IST.
  const MONDAY = new Date('2026-11-30T10:00:00Z');
  // Saturday 5 Dec, 23:30 IST — and one minute past Saturday midnight in IST,
  // which is still Saturday evening in UTC.
  const SAT_NIGHT = new Date('2026-12-05T18:00:00Z');
  const SUN_0001 = new Date('2026-12-05T18:31:00Z');

  t.check('IST: 18:31 UTC Saturday is already Sunday in India', istNow(SUN_0001).today === '2026-12-06' && istNow(SAT_NIGHT).today === '2026-12-05');
  t.check(
    'default: the next six Sundays',
    JSON.stringify(dates()) === JSON.stringify(['2026-12-06', '2026-12-13', '2026-12-20', '2026-12-27', '2027-01-03', '2027-01-10']),
  );
  t.check('a family can still book this Sunday on Saturday night', dates(sched(), SAT_NIGHT)[0] === '2026-12-06');
  const afterMidnight = dates(sched(), SUN_0001);
  t.check('…but not once it is Sunday in India; still six dates', afterMidnight[0] === '2026-12-13' && afterMidnight.length === 6 && afterMidnight[5] === '2027-01-17');
  t.check('staff can still book the test day itself', dates(sched(), SUN_0001, true)[0] === '2026-12-06');
  const sameDay = sched({ sameDayBooking: true, time: '10:00' });
  t.check('same-day booking is open until the reporting time', dates(sameDay, new Date('2026-12-06T04:29:00Z'))[0] === '2026-12-06');
  t.check('…and closes at it', dates(sameDay, new Date('2026-12-06T04:30:00Z'))[0] === '2026-12-13');
  const cancelled = dates(sched({ cancelled: [{ date: '2026-12-13', reason: 'Holiday' }] }));
  t.check('a cancelled Sunday is skipped and another week takes its place', !cancelled.includes('2026-12-13') && cancelled.length === 6 && cancelled[5] === '2027-01-17');
  const withExtra = upcomingDates(sched({ extraDates: ['2026-12-12'] }), MONDAY);
  t.check('an extra date is offered and marked', withExtra.some((d) => d.date === '2026-12-12' && d.extra) && withExtra.length === 7);
  t.check('dates stay in calendar order', withExtra.map((d) => d.date).join() === [...withExtra.map((d) => d.date)].sort().join());
  t.check('switched off: no dates', dates(sched({ enabled: false })).length === 0);
  t.check('another weekday can be chosen', dates(sched({ weekdays: [6] }))[0] === '2026-12-05');
  t.check('count is honoured', dates(sched({ count: 2 })).length === 2);
  t.check('only offered dates are accepted', isOfferedDate('2026-12-06', sched(), MONDAY) && !isOfferedDate('2026-12-07', sched(), MONDAY) && !isOfferedDate('2026-11-29', sched(), MONDAY));

  const demoDates = dates(demo());
  t.check('demo default: twelve dates, Monday to Saturday, from tomorrow', demoDates.length === 12 && demoDates[0] === '2026-12-01' && demoDates.every((d) => weekdayOf(d) !== 0));
  t.check('demo: a chosen set of days', dates(demo({ weekdays: [1, 3, 5], count: 3 })).join() === '2026-12-02,2026-12-04,2026-12-07');
  t.check('weekday wording', weekdaysText([0]) === 'every Sunday' && weekdaysText([1, 2, 3, 4, 5, 6]) === 'Monday to Saturday' && weekdaysText([1, 3, 5]) === 'Monday, Wednesday and Friday');

  t.check('labels are fixed text', dateLabel('2026-12-06') === 'Sunday, 6 December 2026' && shortDateLabel('2026-12-06') === 'Sun, 6 Dec');
  t.check('time labels', timeLabel('10:00') === '10:00 AM' && timeLabel('13:30') === '1:30 PM' && timeLabel('00:15') === '12:15 AM' && timeLabel('') === '');
  t.check('impossible dates are not dates', !isValidYmd('2026-02-30') && !isValidYmd('2026-12-6') && isValidYmd('2028-02-29'));

  const damaged = readCalendar('test', { weekdays: 'x', count: 99, time: '25:00', cancelled: 'nope', name: '' }, {}, MONDAY);
  t.check('a damaged stored value falls back to defaults', damaged.weekdays.join() === '0' && damaged.count === 6 && damaged.time === '' && damaged.name === 'Scholarship Admission Test');
  const bad = refused(() => parseCalendar('test', { time: '9am', count: 0, weekdays: [7], name: 'x', enabled: 'yes' }, MONDAY));
  t.check('an admin save with bad fields is refused field by field', Boolean(bad?.time && bad?.count && bad?.weekdays && bad?.name && bad?.enabled));
  t.check('at least one weekday is required', Boolean(refused(() => parseCalendar('demo', { weekdays: [] }, MONDAY))?.weekdays));
  const pruned = parseCalendar(
    'test',
    { cancelled: [{ date: '2026-11-01', reason: 'old' }, { date: '2026-12-13', reason: 'Holiday' }, { date: '2026-12-13', reason: 'dup' }], extraDates: ['2026-11-02', '2026-12-12', '2026-12-12'] },
    MONDAY,
  );
  t.check('past and repeated dates are dropped on save', pruned.cancelled.length === 1 && pruned.cancelled[0].reason === 'Holiday' && pruned.extraDates.join() === '2026-12-12');
  t.check('a date more than a year out is refused', Boolean(refused(() => parseCalendar('test', { extraDates: ['2028-06-01'] }, MONDAY))?.['extraDates.0']));
  const polluted = parseCalendar('test', JSON.parse('{"orgId":"x","__proto__":{"enabled":false}}'), MONDAY);
  t.check('unknown fields and __proto__ are ignored', !('orgId' in polluted) && polluted.enabled === true);

  const pub = publicCalendar(sched({ cancelled: [{ date: '2026-12-13', reason: 'Diwali' }], note: 'Bring a pen' }), MONDAY);
  t.check('public view: dates and wording only', pub.enabled && pub.dates.length === 6 && !('cancelled' in pub) && !JSON.stringify(pub).includes('Diwali') && pub.note === 'Bring a pen' && pub.days === 'every Sunday');
  t.check('public view: switched off when no date is left', publicCalendar(sched({ enabled: false }), MONDAY).enabled === false);
}

// ── Test date on the enquiry, and enquiries typed in by staff ───────────────
{
  t.check('enquiry: no test date is fine', validateEnquiry({ ...enquiry }).testDate === '');
  t.check('enquiry: "later" means no date', validateEnquiry({ ...enquiry, testDate: 'later' }).testDate === '');
  t.check('enquiry: a real date is kept', validateEnquiry({ ...enquiry, testDate: '2026-12-06' }).testDate === '2026-12-06');
  t.check('enquiry: a malformed date is a field error', Boolean(refused(() => validateEnquiry({ ...enquiry, testDate: '2026-13-01' }))?.testDate));

  const desk = { studentName: 'Diya Patel', classLevel: 9, phone: '9876500000', source: 'walk-in' };
  const ok = validateStaffEnquiry({ ...desk, status: 'enrolled', orgId: 'evil', remark: '  Will visit Sunday  ' });
  t.check('desk: minimal entry is accepted; parent name optional', ok.studentName === 'Diya Patel' && ok.guardianName === '' && ok.phoneNormalized === '9876500000');
  t.check('desk: body cannot set status or orgId', !('status' in ok) && !('orgId' in ok));
  t.check('desk: remark is trimmed', ok.remark === 'Will visit Sunday');
  t.check('desk: consent and merge only when literally true', ok.consent === false && ok.merge === false && validateStaffEnquiry({ ...desk, consent: 'true', merge: 1 }).consent === false);
  t.check('desk: consent recorded when ticked', validateStaffEnquiry({ ...desk, consent: true, merge: true }).consent === true);
  t.check('desk: the source is required and closed', Boolean(refused(() => validateStaffEnquiry({ ...desk, source: '' }))?.source) && Boolean(refused(() => validateStaffEnquiry({ ...desk, source: 'enrollnow' }))?.source));
  t.check('desk: a bad owner is refused', Boolean(refused(() => validateStaffEnquiry({ ...desk, owner: 'admin' }))?.owner) && validateStaffEnquiry({ ...desk, owner: 'me' }).owner === 'me');
  t.check('desk: a follow-up in the past is refused', Boolean(refused(() => validateStaffEnquiry({ ...desk, followUpAt: '2020-01-01' }))?.followUpAt));
  t.check('desk: class 11 still needs a stream', Boolean(refused(() => validateStaffEnquiry({ ...desk, classLevel: 11 }))?.stream));
  t.check('desk: the phone must be a mobile number', Boolean(refused(() => validateStaffEnquiry({ ...desk, phone: '12345' }))?.phone));

  t.check('date change: empty clears; the calendar is required', parseCalendarDateChange({ kind: 'demo', date: '' }).date === '' && Boolean(refused(() => parseCalendarDateChange({ kind: 'party', date: '' }))?.kind));
  t.check('date change: junk refused', Boolean(refused(() => parseCalendarDateChange({ kind: 'test', date: 'sunday' }))?.date));
  t.check('desk: demo date read too', validateStaffEnquiry({ ...desk, demoDate: '2026-12-02' }).demoDate === '2026-12-02' && Boolean(refused(() => validateStaffEnquiry({ ...desk, demoDate: 'x' }))?.demoDate));
  t.check('application: demo date optional, format checked', validateApplication({ ...application }).demoDate === '' && Boolean(refused(() => validateApplication({ ...application, demoDate: '2026/12/02' }))?.demoDate));
  const appAlert = alertText('application', { _id: 'x', student: { name: 'Diya Patel' }, admission: { classLevel: 9 }, demoDate: '2026-12-02' });
  t.check('application alert mentions the demo class date', appAlert.body.includes('Demo class chosen: Wed, 2 Dec'));

  t.check('list filter: upcoming / a date / none', parseLeadListQuery({ testDate: 'upcoming' }).testDate === 'upcoming' && parseLeadListQuery({ testDate: '2026-12-06' }).testDate === '2026-12-06' && parseLeadListQuery({ testDate: 'none' }).testDate === 'none');
  t.check('list filter: junk test date ignored', parseLeadListQuery({ testDate: '$ne' }).testDate === undefined && parseLeadListQuery({ channel: 'desk' }).channel === 'desk');

  const withDate = alertText('enquiry', { _id: 'x', student: { name: 'Diya Patel' }, admission: { classLevel: 9 }, testDate: '2026-12-06' }, enquirySourceLabel('enrollnow'));
  t.check('alert mentions the chosen test date', withDate.body.includes('Sun, 6 Dec') && !withDate.body.includes('Patel'));
  t.check('desk sources have labels', enquirySourceLabel('walk-in') === 'walk-in' && enquirySourceLabel('phone-call') === 'phone call');
}

// ── One lead per child (brothers and sisters on one number) ─────────────────
{
  t.check('child key ignores case, spacing and punctuation', studentKeyOf('  Aarav  SHAH. ') === 'aarav shah' && studentKeyOf('Aarav-Shah') === 'aarav shah');
  t.check('child key ignores accents', studentKeyOf('Zoë') === studentKeyOf('Zoe'));
  t.check('same child: surname added or left out', sameChild('Aarav', 'Aarav Shah') && sameChild('Aarav Kumar Shah', 'aarav shah'));
  t.check('siblings are different children', !sameChild('Aarav Shah', 'Diya Shah') && !sameChild('Aarav', 'Diya'));
  t.check('same first name, different surname: different children', !sameChild('Aarav Shah', 'Aarav Patel'));
  t.check('an empty name never matches', !sameChild('', 'Aarav') && !sameChild('Aarav', ''));

  const family = [
    { _id: 'diya', studentKey: 'diya shah', student: { name: 'Diya Shah' } },
    { _id: 'aarav-old', student: { name: 'Aarav' } }, // made before per-child identity: no key yet
  ];
  t.check('the sibling is found by name', pickChildLead(family, 'diya shah')?._id === 'diya');
  t.check('an older lead without a key is matched by its name', pickChildLead(family, 'Aarav Shah')?._id === 'aarav-old');
  t.check('a new child on the number matches nobody', pickChildLead(family, 'Kabir Shah') === null);
  t.check(
    'an exact key wins over a looser match',
    pickChildLead([{ _id: 'a', student: { name: 'Aarav' } }, { _id: 'b', studentKey: 'aarav shah', student: { name: 'Aarav Shah' } }], 'Aarav Shah')?._id === 'b',
  );

  t.check('old one-per-phone index error is recognised', isLegacyFamilyIndexError({ code: 11000, keyPattern: { orgId: 1, phoneNormalized: 1 } }));
  t.check(
    '…but not the per-child index, or other errors',
    !isLegacyFamilyIndexError({ code: 11000, keyPattern: { orgId: 1, phoneNormalized: 1, studentKey: 1 } }) && !isLegacyFamilyIndexError({ code: 121 }),
  );
  t.check('legacy index recognised from the message too', isLegacyFamilyIndexError({ code: 11000, message: 'E11000 duplicate key error index: orgId_1_phoneNormalized_1' }));
}

t.report();
