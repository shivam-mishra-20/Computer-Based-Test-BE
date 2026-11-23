import { isLegacyDataOwnerRequest } from '../../middlewares/orgScopeGates';
import { staffHolds } from '../../middlewares/requirePermission';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { Router, Request, Response } from 'express';
import multer from 'multer';
import Schedule from '../../models/Schedule';
import Batch from '../../models/Batch';
import User from '../../models/User';
import Leave from '../../models/Leave';
import AppSetting from '../../models/AppSetting';
import { authMiddleware, requireRole } from '../../middlewares/authMiddleware';
import { aiLimiter, uploadLimiter } from '../../middlewares/rateLimiter';
import { sendScheduleNotification, sendTeacherNotification } from '../../services/notificationService';
import { initFirebaseAdmin, uploadToFirebase } from '../../services/firebaseService';
import { cacheMiddleware, invalidateCacheOn } from '../../utils/cacheHelpers';
import { normalizeClassValue } from '../../config/studentBatchConfig';
import { mergeAdvancedBasicBatchValues, getStudentBatchConfigFromDatabase } from '../../services/batchConfigService';
import { getSchedulePolicy } from '../../services/schedule/schedulePolicy';
import {
  ScheduleSession,
  ValidationIssue,
  clampRoomNumber,
  findSessionConflicts,
  hasBlockingIssue,
  isValidTimeString,
  validateSessionSet,
} from '../../services/schedule/scheduleValidator';
import { tenantScope } from '../../core/tenancy';
import { currentOrgId } from '../../core/tenancy/context';
import { preservingTenantContext } from '../../core/tenancy/requestContext';
import { checkEntryBatches } from '../../services/schedule/scheduleBatchResolver';
import { ScheduleExtractionError, extractScheduleFromImage } from '../../services/schedule/scheduleExtractionService';
import { cancelTimetableJob, getTimetableJob, startTimetableJob } from '../../services/aiJobs/timetableJobs';
import { JobRejected, wantsAsync } from '../../services/aiJobs/aiJobService';
import { requireAiPolicySwitch } from '../../core/ai/featureGate';
import {
  SLOT_KEYS,
  invalidateSlotCache,
  timeSlotsForOrg,
  type TimeSlot,
} from '../../core/config/timeSlots';
import { getOrgConfiguration } from '../../core/config/orgConfig';
import { putTenantFile } from '../../core/storage/storageService';
import { INSTITUTE_ACCOUNT_CLAUSE } from '../../utils/instituteAudience';
import { loadStaffAvailability, resolveAvailabilityDate } from '../../services/schedule/staffAvailability';

// Initialize Firebase Admin on module load
let firebaseAdmin: any = null;
function getFirebaseAdmin() {
  if (!firebaseAdmin) {
    try {
      firebaseAdmin = require('firebase-admin');
      initFirebaseAdmin();
    } catch (e) {
      console.warn('Firebase Admin SDK not available');
    }
  }
  return firebaseAdmin;
}

const router = Router();


const DAYS_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// ========================
// UTILITY FUNCTIONS
// ========================

function to12HourLabelBE(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

function parseTimeToMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

/** Takes the organization's slot table rather than reading a module global. */
function getCurrentTimeSlot(slots: TimeSlot[]): { currentSlot: string | null; nextSlot: string | null } {
  const now = new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  let currentSlot = null;
  let nextSlot = null;

  for (let i = 0; i < slots.length; i++) {
    const slotStart = parseTimeToMinutes(slots[i].start);
    const slotEnd = parseTimeToMinutes(slots[i].end);

    if (currentMinutes >= slotStart && currentMinutes < slotEnd) {
      currentSlot = slots[i].start;
      if (i + 1 < slots.length) {
        nextSlot = slots[i + 1].start;
      }
      break;
    } else if (currentMinutes < slotStart) {
      nextSlot = slots[i].start;
      break;
    }
  }

  return { currentSlot, nextSlot };
}

// Check if string is a valid MongoDB ObjectId
function isValidObjectId(id: string): boolean {
  return /^[0-9a-fA-F]{24}$/.test(id);
}

function normalizeClassLevels(input: unknown): string[] {
  if (!Array.isArray(input)) return [];

  const normalized = input
    .map((value) => normalizeClassValue(String(value)))
    .filter((value): value is string => Boolean(value));

  return Array.from(new Set(normalized)).sort((a, b) => Number(a) - Number(b));
}

function normalizeBatchName(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeBatchList(values: unknown, fallback?: unknown): string[] {
  const parsed = Array.isArray(values)
    ? values
    : typeof values === 'string'
      ? values.split(',')
      : [];

  const merged = [...parsed];
  const fallbackBatch = normalizeBatchName(fallback);
  if (fallbackBatch) {
    merged.push(fallbackBatch);
  }

  return Array.from(
    new Set(
      merged
        .map((value) => normalizeBatchName(value))
        .filter(Boolean)
    )
  );
}

function getScheduleBatches(schedule: any): string[] {
  const multi = Array.isArray(schedule?.batches)
    ? schedule.batches
    : [];

  const normalizedMulti = multi
    .map((value: unknown) => normalizeBatchName(value))
    .filter(Boolean);

  if (normalizedMulti.length > 0) {
    return Array.from(new Set(normalizedMulti));
  }

  const single = normalizeBatchName(schedule?.batch);
  return single ? [single] : [];
}

function applyBatchFilter(query: any, batchValue: unknown): void {
  const normalizedBatch = normalizeBatchName(batchValue);
  if (!normalizedBatch) return;

  query.$or = [
    { batch: normalizedBatch },
    { batches: normalizedBatch },
  ];
}

function buildStudentClassAudienceClause(classVariants: string[], userBatch: string) {
  const normalizedBatch = normalizeBatchName(userBatch);
  const classClause: any = {
    classLevel: { $in: classVariants },
  };

  if (normalizedBatch) {
    classClause.$or = [
      { batch: { $in: [normalizedBatch, 'All Batches', 'All'] } },
      { batches: normalizedBatch },
      { batches: { $in: ['All Batches', 'All'] } },
    ];
    return classClause;
  }

  classClause.$or = [
    { batch: { $in: ['', null] } },
    { batch: { $exists: false } },
    { batches: { $size: 0 } },
    { batches: { $exists: false } },
  ];

  return classClause;
}

async function notifyScheduleAudienceByBatches(
  title: string,
  body: string,
  classLevel: string,
  batches: string[]
) {
  const targets = Array.from(
    new Set(batches.map((batch) => normalizeBatchName(batch)).filter(Boolean))
  );

  if (targets.length === 0) {
    await sendScheduleNotification(title, body, classLevel);
    return;
  }

  await Promise.all(
    targets.map((batch) => sendScheduleNotification(title, body, classLevel, batch))
  );
}

/**
 * Sync a Firebase teacher to MongoDB Users collection
 * This ensures Firebase teachers can receive notifications
 */
// Sync Firebase teacher to MongoDB users collection
async function syncFirebaseTeacherToMongo(firebaseTeacherId: string, teacherName: string) {
  try {
    // Skip if it's already a valid MongoDB ObjectId
    if (isValidObjectId(firebaseTeacherId)) {
      return;
    }
    
    // Check if teacher already exists in MongoDB by firebaseUid
    const existingTeacher = await User.findOne({ firebaseUid: firebaseTeacherId });
    if (existingTeacher) {
      console.log(`Teacher ${firebaseTeacherId} already synced to MongoDB`);
      return;
    }
    
    // Create a new MongoDB user for this Firebase teacher
    const newTeacher = new User({
      name: teacherName || 'Firebase Teacher',
      email: `${firebaseTeacherId.toLowerCase()}@firebase.sync`,
      password: `firebase_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      role: 'teacher',
      status: 'approved',
      firebaseUid: firebaseTeacherId,
      authProvider: 'firebase'
    });
    
    await newTeacher.save();
    console.log(`Synced Firebase teacher ${firebaseTeacherId} to MongoDB with _id ${newTeacher._id}`);
  } catch (error: any) {
    // Ignore duplicate key errors (teacher may have been synced by another request)
    if (error.code !== 11000) {
      console.error(`Failed to sync Firebase teacher ${firebaseTeacherId}:`, error.message);
    }
  }
}

/**
 * Resolve teacher name from ID (Mongo ObjectId, Mongo firebaseUid, or Firebase Doc ID)
 * And sync to MongoDB if found in Firebase but not Mongo
 */
async function resolveTeacherNameAndSync(teacherId: string): Promise<string> {
  let teacherName = '';
  
  // 1. Try MongoDB first (if it's a valid ObjectId)
  try {
    if (isValidObjectId(teacherId)) {
      const teacher = await User.findById(teacherId).select('name');
      return teacher?.name || '';
    }
  } catch { /* not a MongoDB ObjectId */ }
  
  // 2. Try MongoDB by firebaseUid if not found
  try {
    const syncedTeacher = await User.findOne({ firebaseUid: teacherId }).select('name');
    if (syncedTeacher) {
      return syncedTeacher.name;
    }
  } catch (e) { console.error('Error finding teacher by firebaseUid:', e); }

  // 3. If still not found, try Firebase and sync to MongoDB
  // Firestore holds ONE institute's people, with no organization on them: only
    // the organization that owns that data reads it. Everyone else is served
    // from their own MongoDB users below.
    const admin = isLegacyDataOwnerRequest() ? getFirebaseAdmin() : null;
  if (admin) {
    try {
      const db = admin.firestore();
      const doc = await db.collection('Users').doc(teacherId).get();
      if (doc.exists) {
        const data = doc.data();
        const att = data?.attendance || {};
        teacherName = att.name || data?.name || data?.displayName || '';
        
        // Sync Firebase teacher to MongoDB for notifications
        if (teacherName) {
           await syncFirebaseTeacherToMongo(teacherId, teacherName);
        }
      }
    } catch (fbError) {
      console.error('Firebase teacher lookup failed:', fbError);
    }
  }
  
  return teacherName;
}

// ========================
// CONFLICT CHECKING (shared by POST /, PUT /:scheduleId, and bulk import)
// ========================

interface ScheduleConflictInput {
  scheduleType: 'regular' | 'custom';
  startTimeSlot: string;
  endTimeSlot?: string;
  dayOfWeek?: number;
  date?: Date | string;
  roomNumber: number;
  teacherId?: string;
  teacherName?: string;
  /** Needed by the combined-batch policy rule — without these, two batches of
   *  one class look like two unrelated classes fighting over a room. */
  classLevel?: string;
  batch?: string;
  batches?: string[];
}

type ScheduleConflictResult =
  | { ok: true }
  | { ok: false; status: number; body: { error: string; leaveDetails?: any } };

/** Slot end time, from the row itself or the organization's slot table. */
function resolveEndTimeSlot(slots: TimeSlot[], startTimeSlot: string, explicitEnd?: string): string {
  if (isValidTimeString(explicitEnd)) return explicitEnd;
  const slot = slots.find((s) => s.start === startTimeSlot);
  if (slot?.end) return slot.end;
  // Unknown slot — assume the institute's standard one-hour block rather than
  // silently treating the row as zero-length (which would never overlap).
  const mins = parseTimeToMinutes(startTimeSlot) + 60;
  return `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

function docToSession(slots: TimeSlot[], doc: any): ScheduleSession {
  return {
    id: String(doc._id || ''),
    classLevel: String(doc.classLevel ?? ''),
    batch: doc.batch || '',
    batches: Array.isArray(doc.batches) ? doc.batches : undefined,
    startTimeSlot: doc.startTimeSlot,
    endTimeSlot: resolveEndTimeSlot(slots, doc.startTimeSlot, doc.endTimeSlot),
    roomNumber: doc.roomNumber ?? null,
    teacherId: doc.teacherId ? String(doc.teacherId) : undefined,
    teacherName: doc.teacherName || undefined,
  };
}

const CONFLICT_CANDIDATE_FIELDS = 'classLevel batch batches startTimeSlot endTimeSlot roomNumber teacherId teacherName';

/**
 * Room/teacher double-booking + teacher-leave overlap for the single-entry
 * create/update routes. The RULES live in scheduleValidator.ts — this function
 * only decides which existing rows are candidates and turns the first blocking
 * issue into an HTTP response, so the manual routes and the bulk importer can
 * never again disagree about what a conflict is.
 */
async function checkScheduleConflict(
  input: ScheduleConflictInput,
  opts: { excludeId?: string } = {}
): Promise<ScheduleConflictResult> {
  const policy = getSchedulePolicy();

  const conflictQuery: any = { isActive: true };
  if (opts.excludeId) conflictQuery._id = { $ne: opts.excludeId };

  if (input.scheduleType === 'regular') {
    conflictQuery.scheduleType = 'regular';
    conflictQuery.dayOfWeek = input.dayOfWeek;
  } else {
    conflictQuery.scheduleType = 'custom';
    // Whole-day window rather than exact Date equality: two rows on the same
    // calendar day can carry different times-of-day and must still be compared.
    const day = new Date(input.date as any);
    const startOfDay = new Date(day);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(day);
    endOfDay.setHours(23, 59, 59, 999);
    conflictQuery.date = { $gte: startOfDay, $lte: endOfDay };
  }

  // Candidates are fetched by day (not by exact start time) so the engine can
  // apply proper overlap detection — the same rule the bulk importer uses.
  const existingDocs = await Schedule.find(conflictQuery).select(CONFLICT_CANDIDATE_FIELDS).lean();

  // Resolved once per call, for this organization, and threaded through
  // everything below — the slot table is no longer a module global.
  const { combined: slots } = await timeSlotsForOrg();

  const candidate: ScheduleSession = {
    classLevel: String(input.classLevel ?? ''),
    batch: input.batch,
    batches: input.batches,
    startTimeSlot: input.startTimeSlot,
    endTimeSlot: resolveEndTimeSlot(slots, input.startTimeSlot, input.endTimeSlot),
    roomNumber: Number.isFinite(Number(input.roomNumber)) ? Number(input.roomNumber) : null,
    teacherId: input.teacherId ? String(input.teacherId) : undefined,
    teacherName: input.teacherName,
  };

  const blocking = findSessionConflicts(candidate, existingDocs.map((doc) => docToSession(slots, doc)), policy)
    .find((i) => i.severity === 'error');
  if (blocking) {
    return { ok: false, status: 400, body: { error: blocking.message } };
  }

  if (
    policy.teacherOnApprovedLeave !== 'off' &&
    input.teacherId &&
    input.scheduleType === 'custom' &&
    input.date
  ) {
    const scheduleDate = new Date(input.date);
    const teacherLeave = await Leave.findOne({
      teacherId: input.teacherId,
      status: 'approved',
      leaveType: { $ne: 'half_day' },
      startDate: { $lte: scheduleDate },
      endDate: { $gte: scheduleDate },
    });
    if (teacherLeave) {
      return {
        ok: false,
        status: 400,
        body: {
          error: `${input.teacherName || 'This teacher'} is on approved leave on ${scheduleDate.toLocaleDateString()}`,
          leaveDetails: {
            startDate: teacherLeave.startDate,
            endDate: teacherLeave.endDate,
            leaveType: teacherLeave.leaveType,
          },
        },
      };
    }
  }

  return { ok: true };
}

// ========================
// BATCH MANAGEMENT
// ========================

/**
 * The fields a client may set on a batch. Never `orgId` (the organization is
 * the caller's, stamped by the tenancy plugin) and never `_id` or timestamps:
 * spreading the body let a request name another organization, which the plugin
 * then refused with a 500 rather than simply ignoring.
 */
function batchFields(body: unknown): Record<string, unknown> {
  const input = (body ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof input.name === 'string') out.name = input.name.trim();
  if (typeof input.isDefault === 'boolean') out.isDefault = input.isDefault;
  if (typeof input.description === 'string') out.description = input.description;
  return out;
}

/** A batch name already used by this organization (unique per organization). */
function isDuplicateBatchName(error: unknown): boolean {
  return (error as { code?: number })?.code === 11000;
}

// Get all batches

router.get('/batches', authMiddleware, async (req: Request, res: Response) => {
  try {
    await mergeAdvancedBasicBatchValues();
    const { classLevel } = req.query;
    
    const query: any = tenantScope();
    if (classLevel) {
      const normalizedClass = normalizeClassValue(String(classLevel));
      query.classLevels = normalizedClass || classLevel;
    }
    
    const batches = await Batch.find(query).sort({ name: 1 });
    res.json(batches);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create new batch
router.post('/batches', authMiddleware, async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'batches.manage'))) {
      return res.status(403).json({ error: 'Only admins can create batches' });
    }

    const normalizedClassLevels = normalizeClassLevels(req.body?.classLevels);
    if (!req.body?.name || normalizedClassLevels.length === 0) {
      return res.status(400).json({ error: 'Batch name and valid class levels are required' });
    }
    
    const batch = new Batch({
      ...batchFields(req.body),
      classLevels: normalizedClassLevels,
    });
    await batch.save();
    res.status(201).json(batch);
  } catch (error: any) {
    if (isDuplicateBatchName(error)) {
      return res.status(409).json({ error: 'A batch with this name already exists' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Update batch
router.put('/batches/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'batches.manage'))) {
      return res.status(403).json({ error: 'Only admins can update batches' });
    }

    const updatePayload: Record<string, unknown> = batchFields(req.body);

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'classLevels')) {
      const normalizedClassLevels = normalizeClassLevels(req.body?.classLevels);
      if (normalizedClassLevels.length === 0) {
        return res.status(400).json({ error: 'At least one valid class level is required' });
      }
      updatePayload.classLevels = normalizedClassLevels;
    }

    // Scoped by organization as well as by id: an id is guessable and a bare
    // findByIdAndUpdate would let one institute rename another's batch.
    const updatedBatch = await Batch.findOneAndUpdate(
      { _id: req.params.id, ...tenantScope() },
      updatePayload,
      { new: true, runValidators: true },
    );

    if (!updatedBatch) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    return res.json(updatedBatch);
  } catch (error: any) {
    if (isDuplicateBatchName(error)) {
      return res.status(409).json({ error: 'A batch with this name already exists' });
    }
    return res.status(500).json({ error: error.message });
  }
});

// Delete batch
router.delete('/batches/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'batches.manage'))) {
      return res.status(403).json({ error: 'Only admins can delete batches' });
    }
    
    const removed = await Batch.findOneAndDelete({ _id: req.params.id, ...tenantScope() });
    if (!removed) return res.status(404).json({ error: 'Batch not found' });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================
// FIREBASE DATA ENDPOINTS
// ========================

// Get students from Firebase Users collection
router.get('/firebase/students', authMiddleware, async (req: Request, res: Response) => {
  try {
    // A roster with emails: staff only, like GET /students. It answered any
    // signed-in account, so a student or parent could list every student.
    if (!(await staffHolds(req, 'students.read'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const { classLevel, batch } = req.query;
    // Firestore holds ONE institute's people, with no organization on them: only
    // the organization that owns that data reads it. Everyone else is served
    // from their own MongoDB users below.
    const admin = isLegacyDataOwnerRequest() ? getFirebaseAdmin() : null;
    
    if (!admin) {
      // Fallback to MongoDB users
      const mongoQuery: any = { role: 'student', ...INSTITUTE_ACCOUNT_CLAUSE, ...tenantScope() };
      if (classLevel) mongoQuery.classLevel = classLevel;
      if (batch) mongoQuery.batch = batch;

      const mongoStudents = await User.find(mongoQuery)
        .select('_id name email classLevel batch')
        .sort({ name: 1 });
      
      return res.json(mongoStudents.map((s: any) => ({
        id: s._id.toString(),
        name: s.name,
        email: s.email,
        classLevel: s.classLevel,
        batch: s.batch,
        source: 'mongodb'
      })));
    }
    
    // Fetch from Firebase
    const db = admin.firestore();
    const snapshot = await db.collection('Users').get();
    
    const students: any[] = [];
    snapshot.forEach((doc: any) => {
      const data = doc.data();
      const att = data.attendance || {};
      const res = data.results || {};
      
      // Role is in results.role
      const role = res.role || data.role || '';
      
      // Skip teachers and admins
      if (role === 'teacher' || role === 'Teacher' || role === 'admin' || role === 'Admin') {
        return;
      }
      
      // Class is at top level, format: "Class 11"
      const rawClass = data.Class || data.classLevel || '';
      // Extract just the number (e.g., "Class 11" -> "11")
      const studentClass = String(rawClass).replace(/^Class\s*/i, '').trim();
      
      // Batch is in attendance.batch
      const studentBatch = att.batch || data.batch || '';
      
      // Name is in attendance.name
      const studentName = att.name || data.name || data.displayName || '';
      
      // Email is in attendance.email
      const studentEmail = att.email || data.email || '';
      
      // Skip if no class (not a student)
      if (!studentClass) {
        return;
      }
      
      // Filter by class level if query param provided
      if (classLevel) {
        const queryClass = String(classLevel).replace(/^Class\s*/i, '').trim();
        if (studentClass !== queryClass) {
          return;
        }
      }
      
      // Filter by batch if query param provided
      if (batch && studentBatch && studentBatch !== batch) {
        return;
      }
      
      students.push({
        id: doc.id,
        name: studentName || 'Unknown',
        email: studentEmail,
        classLevel: studentClass,
        batch: studentBatch,
        phone: att.phone || data.phone,
        source: 'firebase'
      });
    });
    
    // Sort by name
    students.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    
    console.log(`Firebase students: Found ${students.length} students for class=${classLevel}, batch=${batch}`);
    
    res.json(students);
  } catch (error: any) {
    console.error('Error fetching Firebase students:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get teachers from Firebase Users collection
router.get('/firebase/teachers', authMiddleware, async (req: Request, res: Response) => {
  try {
    // Staff contact details: staff only.
    if (!(await staffHolds(req, 'teachers.read'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    // Firestore holds ONE institute's people, with no organization on them: only
    // the organization that owns that data reads it. Everyone else is served
    // from their own MongoDB users below.
    const admin = isLegacyDataOwnerRequest() ? getFirebaseAdmin() : null;
    
    if (!admin) {
      // Fallback to MongoDB teachers
      const mongoTeachers = await User.find({ role: 'teacher' })
        .select('_id name email')
        .sort({ name: 1 });
      
      return res.json(mongoTeachers.map((t: any) => ({
        id: t._id.toString(),
        name: t.name,
        email: t.email,
        source: 'mongodb'
      })));
    }
    
    // Fetch from Firebase
    const db = admin.firestore();
    const snapshot = await db.collection('Users').get();
    
    const teachers: any[] = [];
    snapshot.forEach((doc: any) => {
      const data = doc.data();
      const role = data.role || data.results?.role;
      
      // Only include teachers
      if (role === 'teacher' || role === 'Teacher') {
        teachers.push({
          id: doc.id,
          name: data.name || 'Unknown Teacher',
          email: data.email,
          phone: data.phone,
          subject: data.subject,
          source: 'firebase'
        });
      }
    });
    
    // Sort by name
    teachers.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    
    res.json(teachers);
  } catch (error: any) {
    console.error('Error fetching Firebase teachers:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get unique batches from MongoDB only (Firebase removed due to auth issues)
router.get('/firebase/batches', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { classLevel } = req.query;

    await mergeAdvancedBasicBatchValues();
    
    // Fetch this organization's batches from MongoDB
    const query: any = tenantScope();
    if (classLevel) {
      const normalizedClass = normalizeClassValue(String(classLevel));
      query.classLevels = normalizedClass || classLevel;
    }
    
    const batches = await Batch.find(query).sort({ name: 1 }).lean();
    
    res.json(batches);
  } catch (error: any) {
    console.error('Error fetching batches:', error);
    res.status(500).json({ error: error.message || 'Internal server error fetching batches' });
  }
});

// Get students from MongoDB only (Firebase removed due to auth issues)
router.get('/students', authMiddleware, async (req: Request, res: Response) => {
  try {
    // A roster with phone numbers: staff only. The later duplicate of this
    // route carried the check, but this one answers first.
    if (!(await staffHolds(req, 'students.read'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const { classLevel, batch } = req.query;
    
    // Build query for MongoDB - handle both "9" and "Class 9" formats
    const mongoQuery: any = { role: 'student', status: 'approved', ...INSTITUTE_ACCOUNT_CLAUSE };

    if (classLevel) {
      // Try to match both "9" and "Class 9" formats
      mongoQuery.$or = [
        { classLevel: classLevel },
        { classLevel: `Class ${classLevel}` },
        { classLevel: { $regex: new RegExp(`^Class\\s*${classLevel}$`, 'i') } }
      ];
    }
    
    if (batch) {
      mongoQuery.batch = batch;
    }
    
    // Fetch students from MongoDB
    const mongoStudents = await User.find(mongoQuery)
      .select('_id name email classLevel batch phone')
      .sort({ name: 1 })
      .lean();
    
    // Format response
    const students = mongoStudents.map((s: any) => ({
      id: s._id.toString(),
      name: s.name,
      email: s.email,
      classLevel: s.classLevel,
      batch: s.batch,
      phone: s.phone,
      source: 'mongodb'
    }));
    
    console.log(`Students: Found ${students.length} students for class=${classLevel}, batch=${batch}`);
    console.log(`Query used:`, JSON.stringify(mongoQuery));
    res.json(students);
  } catch (error: any) {
    console.error('Error fetching students:', error);
    res.status(500).json({ error: error.message });
  }
});

// ========================
// TEACHERS & ROOMS
// ========================

// Get all teachers
router.get('/teachers', authMiddleware, async (req: Request, res: Response) => {
  try {
    // Scoped explicitly, for the same reason as the batch endpoints above:
    // reads are unfiltered under `warn`, and the P6 end-to-end suite caught
    // "Abhigyan Gurukull Teacher" being offered in ABC Coaching's schedule
    // form. Staff names are not a cosmetic leak.
    const teachers = await User.find({ role: 'teacher', ...tenantScope() })
      .select('_id name email firebaseUid')
      .sort({ name: 1 });
    res.json(teachers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * The organization's rooms.
 *
 * Was a hardcoded 1–11 — Abhigyan's rooms, expressed as a loop. It now reads
 * the configured rooms, which fall back to exactly that list for an
 * organization that has configured none, so Abhigyan's response is unchanged
 * while an institute with halls and labs gets its own.
 *
 * `number` is retained and remains the 1-based position, because the Schedule
 * schema stores `roomNumber` as a number and every consumer of it expects one.
 */
router.get('/rooms', authMiddleware, async (_req: Request, res: Response) => {
  try {
    const configuration = await getOrgConfiguration();
    res.json(configuration.rooms.map((room, index) => ({ number: index + 1, name: room.name })));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get time slots — this organization's, or the platform defaults.
router.get('/timeslots', authMiddleware, async (req: Request, res: Response) => {
  const slots = await timeSlotsForOrg();
  const { view } = req.query;
  if (view === 'morning') return res.json(slots.morning);
  if (view === 'morning2') return res.json(slots.morning2);
  if (view === 'all') return res.json(slots.combined);
  res.json(slots.evening); // Default
});

// Update time slots
router.put('/timeslots', authMiddleware, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!(await staffHolds(req, 'schedule.manage', 'classes.manage'))) {
      return res.status(403).json({ error: 'Only admins can update time slots' });
    }

    const { morningSlots, morning2Slots, eveningSlots } = req.body;

    // Scoped, so one institute saving its timetable cannot overwrite another's
    // row — which is exactly what a globally-unique `key` used to guarantee.
    const scope = tenantScope();
    const saves: Array<[string, unknown]> = [
      [SLOT_KEYS.morning, morningSlots],
      [SLOT_KEYS.morning2, morning2Slots],
      [SLOT_KEYS.evening, eveningSlots],
    ];
    for (const [key, value] of saves) {
      if (!Array.isArray(value)) continue;
      await AppSetting.findOneAndUpdate(
        { ...scope, key },
        { $set: { value, updatedBy: user?.id } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
    }

    invalidateSlotCache();
    const slots = await timeSlotsForOrg();

    res.json({
      success: true,
      morningSlots: slots.morning,
      morning2Slots: slots.morning2,
      eveningSlots: slots.evening,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================
// TIMETABLE GRID
// ========================

// Get timetable grid for a class/batch
router.get('/timetable', authMiddleware, async (req: Request, res: Response) => {
  try {
    // Resolved first so the grid keys and the response are consistent, and so
    // they belong to the organization asking rather than to whoever saved last.
    const { combined: orgSlots } = await timeSlotsForOrg();

    const { classLevel, batch, dayOfWeek } = req.query;

    // Accept both "11" and "Class 11" formats so nothing is missed
    const rawClass = classLevel as string | undefined;
    const classVariants = rawClass
      ? Array.from(new Set([
          rawClass.trim(),
          `Class ${rawClass.trim().replace(/^Class\s*/i, '')}`,
          rawClass.trim().replace(/^Class\s*/i, ''),
        ])).filter(Boolean)
      : [];

    const query: any = { scheduleType: 'regular', isActive: true };
    if (classVariants.length > 0) query.classLevel = { $in: classVariants };
    if (dayOfWeek !== undefined) query.dayOfWeek = Number(dayOfWeek);

    // Batch filter: include exact batch + "All Batches" / no-batch schedules
    if (batch) {
      const nb = normalizeBatchName(batch as string);
      if (nb) {
        query.$or = [
          { batch: nb },
          { batches: nb },
          { batch: { $in: ['All Batches', 'All', '', null] } },
          { batches: { $in: ['All Batches', 'All'] } },
          { batches: { $size: 0 } },
          { batch: { $exists: false } },
        ];
      }
    }

    const schedules = await Schedule.find(query)
      .populate('teacherId', 'name')
      .sort({ dayOfWeek: 1, startTimeSlot: 1 });

    console.log(`[Timetable] query classVariants=${JSON.stringify(classVariants)} batch=${batch} → ${schedules.length} schedules`);

    // Build grid: initialise all day×slot cells to null, then fill with schedule data
    const grid: any = {};
    DAYS_OF_WEEK.forEach((_day, index) => {
      grid[index] = {};
      orgSlots.forEach(slot => { grid[index][slot.start] = null; });
    });

    schedules.forEach(schedule => {
      if (schedule.dayOfWeek === undefined) return;
      // Ensure the cell exists even if the slot wasn't in TIME_SLOTS
      if (!grid[schedule.dayOfWeek]) grid[schedule.dayOfWeek] = {};
      grid[schedule.dayOfWeek][schedule.startTimeSlot] = {
        _id: schedule._id,
        title: schedule.title,
        subject: schedule.subject,
        scheduleType: schedule.scheduleType,
        type: schedule.type,
        dayOfWeek: schedule.dayOfWeek,
        startTimeSlot: schedule.startTimeSlot,
        endTimeSlot: schedule.endTimeSlot,
        roomNumber: schedule.roomNumber,
        teacherName: schedule.teacherName || (schedule.teacherId as any)?.name,
        teacherId: typeof schedule.teacherId === 'object' && schedule.teacherId !== null
          ? (schedule.teacherId as any)._id?.toString() || (schedule.teacherId as any).id?.toString()
          : schedule.teacherId,
        batch: normalizeBatchName((schedule as any).batch),
        batches: getScheduleBatches(schedule),
        batchLabel: getScheduleBatches(schedule).join(', ') || normalizeBatchName((schedule as any).batch) || '',
        classLevel: schedule.classLevel,
        students: schedule.students || [],
      };
    });

    // Build schedule-derived time slots so the frontend can always render occupied columns
    const scheduleTimeSlots = schedules
      .filter(s => s.startTimeSlot && s.endTimeSlot)
      .map(s => ({ start: s.startTimeSlot, end: s.endTimeSlot, label: `${to12HourLabelBE(s.startTimeSlot)} - ${to12HourLabelBE(s.endTimeSlot)}` }));

    res.json({
      grid,
      timeSlots: orgSlots,
      scheduleTimeSlots,   // extra: actual slots used by schedules
      days: DAYS_OF_WEEK
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================
// LIVE SCHEDULE
// ========================

// Staff availability — every teacher's classes and free slots for one day.
// Staff only: colleagues' timetables and leave status are not student data.
// Cached per viewer (the payload marks "you"), and any schedule write clears it
// through the existing `schedule` invalidation pattern; leave changes age out
// within the TTL.
router.get(
  '/staff-availability',
  authMiddleware,
  requireRole('teacher', 'admin'),
  cacheMiddleware({
    ttl: 60,
    keyFn: (req) => `schedule-staff-availability:user:${(req as any).user.id}:${String(req.query.date || 'today')}`,
  }),
  async (req: Request, res: Response) => {
    try {
      const day = resolveAvailabilityDate(req.query.date);
      if (!day) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      const payload = await loadStaffAvailability({ ...day, viewerId: (req as any).user?.id });
      res.json(payload);
    } catch (error: any) {
      console.error('Error building staff availability:', error);
      res.status(500).json({ error: 'Could not load staff availability' });
    }
  }
);

// Get institute-wide view of all classes for a specific date
router.get('/institute-view', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { date } = req.query;
    
    // Parse date or use today
    const targetDate = date ? new Date(date as string) : new Date();
    const dayOfWeek = targetDate.getDay();
    
    // Get start and end of the day
    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);
    
    // Fetch all regular schedules for this day of week
    const regularSchedules = await Schedule.find({
      scheduleType: 'regular',
      dayOfWeek,
      isActive: true
    })
      .populate('teacherId', 'name')
      .sort({ startTimeSlot: 1 })
      .lean();
    
    // Fetch all custom schedules for this specific date
    const customSchedules = await Schedule.find({
      scheduleType: 'custom',
      date: { $gte: startOfDay, $lte: endOfDay },
      isActive: true
    })
      .populate('teacherId', 'name')
      .sort({ startTimeSlot: 1 })
      .lean();
    
    // Combine and format all schedules
    const allSchedules = [...regularSchedules, ...customSchedules].map(formatScheduleResponse);
    
    res.json(allSchedules);
  } catch (error: any) {
    console.error('Error fetching institute view:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get current and next class for a user - Cached per user for 1 minute (keep status fresh)
router.get('/live', authMiddleware, cacheMiddleware({ ttl: 60, keyFn: (req) => `schedule-live:user:${(req as any).user.id}` }), async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    // Fetch full user details from DB to get classLevel and batch
    const user = await User.findById(authUser.id);
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    const today = new Date();
    const dayOfWeek = today.getDay();
    const { combined: liveSlots } = await timeSlotsForOrg();
    let { currentSlot, nextSlot } = getCurrentTimeSlot(liveSlots);
    
    let currentClass = null;
    let nextClass = null;
    
    // Normalize class level (remove "Class " prefix if present)
    const userClassLevel = String(user.classLevel || '').replace(/^Class\s*/i, '').trim();
    const userBatch = user.batch || '';
    
    console.log(`[Schedule Live] User: ${user.name}, Class: ${userClassLevel}, Batch: ${userBatch}, Day: ${dayOfWeek}`);
    
    // Build query based on user role
    const baseQuery: any = { isActive: true };
    
    if (user.role === 'student') {
      const classAudience = buildStudentClassAudienceClause(
        [userClassLevel, `Class ${userClassLevel}`, user.classLevel].filter(Boolean) as string[],
        userBatch
      );

      baseQuery.$or = [
        classAudience,
        { students: user.id },
        { students: user.firebaseUid }
      ];
    } else if (user.role === 'teacher') {
      // Match by teacherId OR teacherName (case-insensitive)
      // Note: Some schedules store teacher name in teacherId field
      baseQuery.$or = [
        { teacherId: user.id },
        { teacherId: user.firebaseUid },
        { teacherId: user._id?.toString() },
        { teacherId: user.name }, // Some schedules store name in teacherId
        { teacherId: { $regex: new RegExp(`^${user.name?.trim()}$`, 'i') } },
        { teacherName: user.name },
        { teacherName: { $regex: new RegExp(`^${user.name?.trim()}$`, 'i') } }
      ];
    }
    
    // Fix: Use $and to combine baseQuery filters with time slot check
    // This prevents baseQuery.$or from being overwritten by the time slot $or
    if (currentSlot) {
      currentClass = await Schedule.findOne({
        $and: [
          baseQuery,
          {
            $or: [
              { startTimeSlot: currentSlot }, 
              { startTimeslot: currentSlot }
            ]
          }
        ],
        scheduleType: 'regular',
        dayOfWeek
      }).lean();
    }
    
    if (nextSlot) {
      nextClass = await Schedule.findOne({
        $and: [
          baseQuery,
          {
            $or: [
              { startTimeSlot: nextSlot },
              { startTimeslot: nextSlot }
            ]
          }
        ],
        scheduleType: 'regular',
        dayOfWeek
      }).lean();
    }
    
    // Also check custom schedules for today
    const startOfDay = new Date(today);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(today);
    endOfDay.setHours(23, 59, 59, 999);
    
    const customSchedules = await Schedule.find({
      ...baseQuery,
      scheduleType: 'custom',
      date: { $gte: startOfDay, $lte: endOfDay }
    }).sort({ startTimeSlot: 1 }).lean();
    
    // Get today's full schedule
    let todayRegular = await Schedule.find({
      ...baseQuery,
      scheduleType: 'regular',
      dayOfWeek
    }).lean(); 
    
    // FALLBACK: If strict match returns nothing, try relaxed batch match but still enforce batch
    if (todayRegular.length === 0 && user.role === 'student') {
      console.log('[Schedule Live] Strict match failed, trying relaxed batch match (still batch-restricted)...');
      const classLevels = [userClassLevel, `Class ${userClassLevel}`, user.classLevel].filter(Boolean);
      const batchValues = userBatch
        ? [userBatch, 'All Batches', 'All', '', null]
        : ['All Batches', 'All', '', null];

      const fallbackQuery: any = {
        isActive: true,
        classLevel: { $in: classLevels },
        $or: [
          { batch: { $in: batchValues } },
          { batch: { $exists: false } },
          { batches: { $in: userBatch ? [userBatch, 'All Batches', 'All'] : ['All Batches', 'All'] } },
          { batches: { $size: 0 } },
          { batches: { $exists: false } },
          { students: user.id },
          { students: user.firebaseUid }
        ]
      };

      todayRegular = await Schedule.find({
        ...fallbackQuery,
        scheduleType: 'regular',
        dayOfWeek
      }).lean();
    }

    const nowMinutes = today.getHours() * 60 + today.getMinutes();
    const getScheduleStartMinutes = (s: any) => parseTimeToMinutes(s.startTimeSlot || s.startTimeslot || '00:00');
    const getScheduleEndMinutes = (s: any) => parseTimeToMinutes(s.endTimeSlot || s.endTimeslot || '23:59');
    const sortedRegular = [...todayRegular].sort(
      (a, b) => getScheduleStartMinutes(a) - getScheduleStartMinutes(b)
    );

    if (!currentClass) {
      currentClass = sortedRegular.find(
        (s) => nowMinutes >= getScheduleStartMinutes(s) && nowMinutes < getScheduleEndMinutes(s)
      ) || null;
      if (currentClass) {
        currentSlot = currentClass.startTimeSlot || currentClass.startTimeslot || currentSlot;
      }
    }

    if (!nextClass) {
      nextClass = sortedRegular.find((s) => getScheduleStartMinutes(s) > nowMinutes) || null;
      if (nextClass) {
        nextSlot = nextClass.startTimeSlot || nextClass.startTimeslot || nextSlot;
      }
    }
    
    // Merge and sort in memory to handle field casing issues safely
    const allSchedules = [...todayRegular, ...customSchedules].map(s => {
      // Ensure compatible type for formatScheduleResponse (which takes any)
      return s as any;
    });

    // Helper to get start time safely
    const getStartTime = (s: any) => s.startTimeSlot || s.startTimeslot || '00:00';

    allSchedules.sort((a, b) => {
      return getStartTime(a).localeCompare(getStartTime(b));
    });
    
    console.log(`[Schedule Live] Found ${todayRegular.length} regular + ${customSchedules.length} custom schedules`);
    
    res.json({
      currentClass: currentClass ? formatScheduleResponse(currentClass) : null,
      nextClass: nextClass ? formatScheduleResponse(nextClass) : null,
      todaySchedule: allSchedules.map(formatScheduleResponse),
      currentTime: today.toISOString(),
      dayOfWeek,
      currentSlot,
      nextSlot,
      debug: {
        userClass: userClassLevel,
        userBatch,
        userRole: user.role, 
        baseQuery: JSON.stringify(baseQuery)
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

function formatScheduleResponse(schedule: any) {
  // Calculate status
  let status = 'upcoming';
  const now = new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  
  // Handle casing for startTimeSlot/startTimeslot
  const startTime = schedule.startTimeSlot || schedule.startTimeslot || '00:00';
  const endTime = schedule.endTimeSlot || schedule.endTimeslot || '23:59';
  
  const start = parseInt(startTime.split(':')[0]) * 60 + parseInt(startTime.split(':')[1]);
  const end = parseInt(endTime.split(':')[0]) * 60 + parseInt(endTime.split(':')[1]);
  
  if (currentMinutes >= end) {
    status = 'past';
  } else if (currentMinutes >= start && currentMinutes < end) {
    status = 'ongoing';
  }
  
  const batches = getScheduleBatches(schedule);

  return {
    _id: schedule._id,
    title: schedule.title,
    type: schedule.type,
    subject: schedule.subject,
    scheduleType: schedule.scheduleType,
    startTimeSlot: startTime,
    endTimeSlot: endTime,
    roomNumber: schedule.roomNumber,
    classLevel: schedule.classLevel,
    batch: normalizeBatchName(schedule.batch),
    batches,
    batchLabel: batches.length > 0 ? batches.join(', ') : 'No Batch',
    teacherName: schedule.teacherName || 'TBA',
    teacherId: schedule.teacherId,
    students: schedule.students || [],
    dayOfWeek: schedule.dayOfWeek,
    date: schedule.date,
    status // 'past', 'ongoing', 'upcoming'
  };
}

// ========================
// DAY VIEW - Student's personalized schedule for a specific date
// ========================

// Get schedules for the logged-in user for a specific day (used by "My Schedule" in the app)
router.get('/day-view', authMiddleware, async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const user = await User.findById(authUser.id);
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    const { date } = req.query;
    
    // Parse date or use today
    const targetDate = date ? new Date(date as string) : new Date();
    const dayOfWeek = targetDate.getDay();
    
    // Get start and end of the day for custom schedule lookup
    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);
    
    // Normalize class level (remove "Class " prefix if present)
    const userClassLevel = String(user.classLevel || '').replace(/^Class\s*/i, '').trim();
    const userBatch = user.batch || '';
    
    console.log(`[Day View] User: ${user.name}, Class: ${userClassLevel}, Batch: ${userBatch}, Day: ${dayOfWeek}, Date: ${date}`);
    
    // Build query based on user role
    const baseQuery: any = { isActive: true };
    
    if (user.role === 'student') {
      const classAudience = buildStudentClassAudienceClause(
        [userClassLevel, `Class ${userClassLevel}`, user.classLevel].filter(Boolean) as string[],
        userBatch
      );

      baseQuery.$or = [
        classAudience,
        { students: user.id },
        { students: user.firebaseUid }
      ];
    } else if (user.role === 'teacher') {
      // Match by teacherId OR teacherName (case-insensitive)
      // Note: Some schedules store teacher name in teacherId field
      baseQuery.$or = [
        { teacherId: user.id },
        { teacherId: user.firebaseUid },
        { teacherId: user._id?.toString() },
        { teacherId: user.name },
        { teacherId: { $regex: new RegExp(`^${user.name?.trim()}$`, 'i') } },
        { teacherName: user.name },
        { teacherName: { $regex: new RegExp(`^${user.name?.trim()}$`, 'i') } }
      ];
    }
    
    // Fetch regular schedules for this day of week
    let regularSchedules = await Schedule.find({
      ...baseQuery,
      scheduleType: 'regular',
      dayOfWeek
    }).lean();
    
    // FALLBACK for students: If strict match returns nothing, try with relaxed batch matching
    // but still enforce that the schedule is either for the student's batch, all batches, or no batch
    if (regularSchedules.length === 0 && user.role === 'student') {
      console.log('[Day View] Strict match failed, trying relaxed batch match (still batch-restricted)...');
      const classLevels = [userClassLevel, `Class ${userClassLevel}`, user.classLevel].filter(Boolean);
      const batchValues = userBatch
        ? [userBatch, 'All Batches', 'All', '', null]
        : ['All Batches', 'All', '', null];

      const fallbackQuery: any = {
        isActive: true,
        classLevel: { $in: classLevels },
        $or: [
          { batch: { $in: batchValues } },
          { batch: { $exists: false } },
          { batches: { $in: userBatch ? [userBatch, 'All Batches', 'All'] : ['All Batches', 'All'] } },
          { batches: { $size: 0 } },
          { batches: { $exists: false } },
          { students: user.id },
          { students: user.firebaseUid }
        ]
      };

      regularSchedules = await Schedule.find({
        ...fallbackQuery,
        scheduleType: 'regular',
        dayOfWeek
      }).lean();
    }
    
    // Fetch custom schedules for this specific date
    const customSchedules = await Schedule.find({
      ...baseQuery,
      scheduleType: 'custom',
      date: { $gte: startOfDay, $lte: endOfDay }
    }).lean();
    
    // Merge and sort
    const allSchedules = [...regularSchedules, ...customSchedules];
    
    // Helper to get start time safely
    const getStartTime = (s: any) => s.startTimeSlot || s.startTimeslot || '00:00';
    
    allSchedules.sort((a, b) => {
      return getStartTime(a).localeCompare(getStartTime(b));
    });
    
    console.log(`[Day View] Found ${regularSchedules.length} regular + ${customSchedules.length} custom schedules`);
    
    res.json(allSchedules.map(formatScheduleResponse));
  } catch (error: any) {
    console.error('Error in day-view:', error);
    res.status(500).json({ error: error.message });
  }
});

// ========================
// SCHEDULE CRUD
// ========================

// Get schedules (with filters)
router.get('/', authMiddleware, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const { scheduleType, classLevel, batch, startDate, endDate } = req.query;
    
    const query: any = { isActive: true };

    if (scheduleType) query.scheduleType = scheduleType;

    // Accept both "11" and "Class 11" formats
    if (classLevel) {
      const raw = (classLevel as string).trim();
      const stripped = raw.replace(/^Class\s*/i, '');
      query.classLevel = { $in: Array.from(new Set([raw, `Class ${stripped}`, stripped])) };
    }

    applyBatchFilter(query, batch);
    
    // Date range for custom schedules
    if (startDate && endDate) {
      query.date = {
        $gte: new Date(startDate as string),
        $lte: new Date(endDate as string)
      };
    }
    
    // Filter for students
    if (user.role === 'student') {
      const normalizedUserBatch = normalizeBatchName(user.batch);
      query.$or = [
        {
          classLevel: user.classLevel,
          $or: normalizedUserBatch
            ? [
                { batch: normalizedUserBatch },
                { batches: normalizedUserBatch },
              ]
            : [
                { batch: { $in: ['', null] } },
                { batches: { $size: 0 } },
              ]
        },
        { students: user.id }
      ];
    } else if (user.role === 'teacher') {
      // Match by teacherId OR teacherName (case-insensitive)
      // Note: Some schedules store teacher name in teacherId field
      query.$or = [
        { teacherId: user.id },
        { teacherId: user._id?.toString() },
        { teacherId: user.firebaseUid },
        { teacherId: user.name },
        { teacherId: { $regex: new RegExp(`^${user.name?.trim()}$`, 'i') } },
        { teacherName: user.name },
        { teacherName: { $regex: new RegExp(`^${user.name?.trim()}$`, 'i') } }
      ];
    }
    
    const schedules = await Schedule.find(query)
      .populate('teacherId', 'name')
      .sort({ dayOfWeek: 1, startTimeSlot: 1 });
    
    res.json(schedules.map(formatScheduleResponse));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get schedule for a specific day (defaults to today)
router.get('/day-view', authMiddleware, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const dateStr = req.query.date as string;
    
    // Use provided date or default to today
    const targetDate = dateStr ? new Date(dateStr) : new Date();
    
    // check if valid date
    if (isNaN(targetDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date format' });
    }

    const dayOfWeek = targetDate.getDay();
    
    const baseQuery: any = { isActive: true };
    
    if (user.role === 'student') {
      const normalizedUserBatch = normalizeBatchName(user.batch);
      baseQuery.$or = [
        {
          classLevel: user.classLevel,
          $or: normalizedUserBatch
            ? [
                { batch: normalizedUserBatch },
                { batches: normalizedUserBatch },
              ]
            : [
                { batch: { $in: ['', null] } },
                { batches: { $size: 0 } },
              ]
        },
        { students: user.id },
        { students: user.firebaseUid }
      ];
    } else if (user.role === 'teacher') {
      // Match by teacherId OR teacherName (case-insensitive)
      // Note: Some schedules store teacher name in teacherId field
      baseQuery.$or = [
        { teacherId: user.id },
        { teacherId: user._id?.toString() },
        { teacherId: user.firebaseUid },
        { teacherId: user.name },
        { teacherId: { $regex: new RegExp(`^${user.name?.trim()}$`, 'i') } },
        { teacherName: user.name },
        { teacherName: { $regex: new RegExp(`^${user.name?.trim()}$`, 'i') } }
      ];
    }
    
    // Regular schedule for this day of week
    const regularSchedules = await Schedule.find({
      ...baseQuery,
      scheduleType: 'regular',
      dayOfWeek
    }).sort({ startTimeSlot: 1 });
    
    // Custom schedules for this specific date
    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);
    
    const customSchedules = await Schedule.find({
      ...baseQuery,
      scheduleType: 'custom',
      date: { $gte: startOfDay, $lte: endOfDay }
    }).sort({ startTimeSlot: 1 });
    
    res.json([...regularSchedules, ...customSchedules].map(formatScheduleResponse));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get complete institute schedule for a specific date (Admin/Public view)
router.get('/institute-view', authMiddleware, async (req: Request, res: Response) => {
  try {
    const dateStr = req.query.date as string;
    const targetDate = dateStr ? new Date(dateStr) : new Date();

    if (isNaN(targetDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date format' });
    }

    const dayOfWeek = targetDate.getDay();
    const baseQuery: any = { isActive: true };

    // Regular schedule matching day of week
    const regularSchedules = await Schedule.find({
      ...baseQuery,
      scheduleType: 'regular',
      dayOfWeek
    }).sort({ startTimeSlot: 1, classLevel: 1, batch: 1 });

    // Custom schedules for this specific date
    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);

    const customSchedules = await Schedule.find({
      ...baseQuery,
      scheduleType: 'custom',
      date: { $gte: startOfDay, $lte: endOfDay }
    }).sort({ startTimeSlot: 1, classLevel: 1, batch: 1 });

    res.json([...regularSchedules, ...customSchedules].map(formatScheduleResponse));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create schedule - Invalidates schedule caches
router.post('/', authMiddleware, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!(await staffHolds(req, 'schedule.manage'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    
    const { teacherId, batches: rawBatches, ...scheduleData } = req.body;
    const normalizedBatches = normalizeBatchList(rawBatches, scheduleData.batch);
    const primaryBatch = normalizedBatches[0] || '';
    
    // Get teacher name for denormalization (try MongoDB first, then Firebase)
    let teacherName = '';
    if (teacherId) {
      teacherName = await resolveTeacherNameAndSync(teacherId);
    }
    
    // Check for conflicts (room + teacher double-booking, teacher leave) — shared helper
    const conflictResult = await checkScheduleConflict({
      scheduleType: scheduleData.scheduleType,
      startTimeSlot: scheduleData.startTimeSlot,
      endTimeSlot: scheduleData.endTimeSlot,
      dayOfWeek: scheduleData.dayOfWeek,
      date: scheduleData.date,
      roomNumber: scheduleData.roomNumber,
      teacherId,
      teacherName,
      classLevel: scheduleData.classLevel,
      batch: primaryBatch,
      batches: normalizedBatches,
    });
    if (conflictResult.ok === false) {
      return res.status(conflictResult.status).json(conflictResult.body);
    }

    // For regular schedules: also check for clashes with future custom schedules
    // on the same day of week. Evaluated through the same rule engine, so the
    // combined-batch policy applies here too — a regular 11th B1 slot must not
    // be rejected by a custom 11th B2 session sharing its room.
    if (scheduleData.scheduleType === 'regular') {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      // MongoDB $dayOfWeek: 1=Sunday, 2=Monday ... 7=Saturday; JS: 0=Sunday, 1=Monday
      const mongoDay = (Number(scheduleData.dayOfWeek) % 7) + 1;

      const futureCustomDocs = await Schedule.find({
        isActive: true,
        scheduleType: 'custom',
        date: { $gte: today },
        $expr: { $eq: [{ $dayOfWeek: '$date' }, mongoDay] },
      })
        .select(`${CONFLICT_CANDIDATE_FIELDS} date`)
        .lean();

      const { combined: slots } = await timeSlotsForOrg();

      const candidate: ScheduleSession = {
        classLevel: String(scheduleData.classLevel ?? ''),
        batch: primaryBatch,
        batches: normalizedBatches,
        startTimeSlot: scheduleData.startTimeSlot,
        endTimeSlot: resolveEndTimeSlot(slots, scheduleData.startTimeSlot, scheduleData.endTimeSlot),
        roomNumber: Number.isFinite(Number(scheduleData.roomNumber)) ? Number(scheduleData.roomNumber) : null,
        teacherId: teacherId ? String(teacherId) : undefined,
        teacherName,
      };

      for (const doc of futureCustomDocs) {
        const blocking = findSessionConflicts(candidate, [docToSession(slots, doc)]).find(
          (i) => i.severity === 'error'
        );
        if (blocking) {
          const d = new Date((doc as any).date).toLocaleDateString('en-IN');
          return res.status(400).json({
            error: `${blocking.message} That is a custom class on ${d} — remove or reschedule it first.`,
          });
        }
      }
    }

    // Teacher-leave overlap for custom schedules is already covered by checkScheduleConflict above.

    const schedule = new Schedule({
      ...scheduleData,
      batch: primaryBatch,
      batches: normalizedBatches,
      teacherId,
      teacherName,
      createdBy: user.id
    });
    
    await schedule.save();
    
    // Send notifications
    const dayName = scheduleData.dayOfWeek !== undefined ? DAYS_OF_WEEK[scheduleData.dayOfWeek] : '';
    const { combined: labelSlots } = await timeSlotsForOrg();
    const timeLabel = labelSlots.find(t => t.start === scheduleData.startTimeSlot)?.label || scheduleData.startTimeSlot;
    
    const notificationTitle = `New Class: ${schedule.subject}`;
    const notificationBody = schedule.scheduleType === 'regular'
      ? `${schedule.subject} class scheduled every ${dayName} at ${timeLabel} in Room ${schedule.roomNumber}`
      : `${schedule.subject} class on ${new Date(schedule.date!).toLocaleDateString()} at ${timeLabel} in Room ${schedule.roomNumber}`;
    
    // Notify students
    notifyScheduleAudienceByBatches(
      notificationTitle,
      notificationBody,
      schedule.classLevel,
      getScheduleBatches(schedule)
    ).catch(err => console.error('Schedule notification failed:', err));
    
    // Notify teacher
    if (teacherId) {
      sendTeacherNotification(
        teacherId,
        `New Class Assigned: ${schedule.subject}`,
        notificationBody
      ).catch(err => console.error('Teacher notification failed:', err));
    }
    
    res.status(201).json(schedule);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Update schedule - Invalidates schedule caches
router.put('/:scheduleId', authMiddleware, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'schedule.manage'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    
    const { teacherId, batches: rawBatches, ...updateData } = req.body;

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'batches') || Object.prototype.hasOwnProperty.call(req.body || {}, 'batch')) {
      const normalizedBatches = normalizeBatchList(rawBatches, updateData.batch);
      updateData.batches = normalizedBatches;
      updateData.batch = normalizedBatches[0] || '';
    }

    // Get teacher name if changed
    let resolvedTeacherName = '';
    if (teacherId) {
      resolvedTeacherName = await resolveTeacherNameAndSync(teacherId);
      updateData.teacherName = resolvedTeacherName || '';
      updateData.teacherId = teacherId;
    }

    // Fetch current document to fill in any fields not present in updateData
    const existing = await Schedule.findOne({ _id: req.params.scheduleId, ...tenantScope() });
    if (!existing) {
      return res.status(404).json({ error: 'Schedule not found' });
    }

    const effectiveStart = updateData.startTimeSlot || existing.startTimeSlot;
    const effectiveType: string = updateData.scheduleType || existing.scheduleType;
    const effectiveDayOfWeek = updateData.dayOfWeek ?? existing.dayOfWeek;
    const effectiveDate = updateData.date || existing.date;
    const effectiveRoom = updateData.roomNumber ?? existing.roomNumber;
    const effectiveTeacherId = teacherId || existing.teacherId;
    const effectiveEnd = updateData.endTimeSlot || existing.endTimeSlot;
    const effectiveClassLevel = updateData.classLevel ?? existing.classLevel;
    const effectiveBatches =
      updateData.batches ?? (Array.isArray(existing.batches) ? existing.batches : undefined);
    const effectiveBatch = updateData.batch ?? existing.batch;

    // Conflict check (room + teacher double-booking, teacher leave) — exclude self, shared helper.
    // Note: this now also enforces the teacher-leave check for custom schedules, which PUT
    // previously lacked (POST already had it) — an intentional fix, not just a refactor.
    const conflictResult = await checkScheduleConflict(
      {
        scheduleType: effectiveType as 'regular' | 'custom',
        startTimeSlot: effectiveStart,
        endTimeSlot: effectiveEnd,
        dayOfWeek: effectiveDayOfWeek,
        date: effectiveDate,
        roomNumber: effectiveRoom,
        teacherId: effectiveTeacherId,
        teacherName: resolvedTeacherName || existing.teacherName,
        classLevel: effectiveClassLevel,
        batch: effectiveBatch,
        batches: effectiveBatches,
      },
      { excludeId: req.params.scheduleId }
    );
    if (conflictResult.ok === false) {
      return res.status(conflictResult.status).json(conflictResult.body);
    }

    const schedule = await Schedule.findOneAndUpdate(
      { _id: req.params.scheduleId, ...tenantScope() },
      updateData,
      { new: true }
    );

    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    
    // Send update notification
    notifyScheduleAudienceByBatches(
      `Schedule Updated: ${schedule.subject}`,
      'Class schedule has been updated. Please check the timetable for details.',
      schedule.classLevel,
      getScheduleBatches(schedule)
    ).catch(err => console.error('Update notification failed:', err));
    
    res.json(schedule);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Delete schedule
// Get students from both MongoDB and Firebase for targeting
router.get('/students', authMiddleware, async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'students.read'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const { classLevel, batch, search } = req.query;
    const students: any[] = [];

    // 1. Fetch from MongoDB
    const mongoQuery: any = { role: 'student', ...INSTITUTE_ACCOUNT_CLAUSE };
    if (classLevel) mongoQuery.classLevel = classLevel;
    if (batch) mongoQuery.batch = batch;
    if (search) {
      mongoQuery.name = { $regex: search, $options: 'i' };
    }

    const mongoStudents = await User.find(mongoQuery)
      .select('name email classLevel batch fcmToken')
      .lean();

    students.push(...mongoStudents.map(s => ({
      id: s._id,
      name: s.name,
      email: s.email,
      classLevel: s.classLevel,
      batch: s.batch,
      source: 'mongo',
      pushToken: s.pushToken
    })));

    // 2. Fetch from Firebase
    try {
      // Firestore holds ONE institute's people, with no organization on them: only
    // the organization that owns that data reads it. Everyone else is served
    // from their own MongoDB users below.
    const admin = isLegacyDataOwnerRequest() ? getFirebaseAdmin() : null;
      if (admin) {
        let firestoreQuery = admin.firestore().collection('users')
          .where('role', '==', 'student');
        
        if (classLevel) firestoreQuery = firestoreQuery.where('classLevel', '==', classLevel);
        if (batch) firestoreQuery = firestoreQuery.where('batch', '==', batch);
        
        const snapshot = await firestoreQuery.get();
        
        snapshot.docs.forEach((doc: any) => {
          const data = doc.data();
          // Simple client-side search filter for Firebase results if search param exists
          if (search && !data.name?.toLowerCase().includes((search as string).toLowerCase())) {
            return;
          }
          
          // Avoid duplicates if user exists in both (matching by email)
          if (!students.find(s => s.email === data.email)) {
            students.push({
              id: doc.id,
              name: data.name || 'Unknown Student',
              email: data.email,
              classLevel: data.classLevel,
              batch: data.batch,
              source: 'firebase',
              fcmToken: data.fcmToken
            });
          }
        });
      }
    } catch (fbError) {
      console.error('Error fetching from Firebase:', fbError);
      // Continue with just Mongo students if Firebase fails
    }

    res.json(students);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});
// Delete schedule - Invalidates schedule caches
/**
 * Clear every class scheduled for ONE date. Silently.
 *
 * ── Why this is its own route ───────────────────────────────────────────────
 * Deleting twenty-odd sessions one at a time fires twenty-odd "Class
 * Cancelled" pushes at every affected student, for a day that is usually being
 * cleared precisely because it was entered wrong — a bad photo import, a
 * duplicated day. The notification is the problem, not a side effect of it, so
 * this route sends NONE. That is the whole reason it exists rather than the UI
 * looping over `DELETE /:scheduleId`.
 *
 * ── What it touches, and what it deliberately does not ──────────────────────
 * CUSTOM sessions on that date only. A regular slot is a WEEKLY commitment that
 * merely happens to fall on the date being cleared; retiring it here would
 * silently cancel every future Tuesday because one Tuesday was wrong. Weekly
 * slots are ended from their own row, where the consequence is visible.
 *
 * ── Retire, not erase ───────────────────────────────────────────────────────
 * Same rule as the single delete: rows are deactivated, not dropped, so a day
 * that genuinely ran stays in the history every report reads. Every live view
 * filters `isActive`, and so does conflict validation — so a cleared date is
 * immediately free to re-import, which is the common next step. `?hard=true`
 * erases instead, for a day that never ran and should leave no trace.
 */
router.delete('/date/:date', authMiddleware, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    // Admin only. The single-session delete allows teachers, but wiping a whole
    // day for every class at once is not the same authority.
    if (!(await staffHolds(req, 'schedule.manage', 'classes.manage'))) {
      return res.status(403).json({ error: 'Only admins can clear a whole day of classes' });
    }

    const date = String(req.params.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required' });
    }

    const hard = String(req.query.hard || '') === 'true';
    const scope = {
      ...tenantScope(),
      scheduleType: 'custom' as const,
      date,
      ...(hard ? {} : { isActive: true }),
    };

    if (hard) {
      const result = await Schedule.deleteMany(scope);
      console.log(`[schedule] ${user.id} hard-cleared ${result.deletedCount ?? 0} custom session(s) on ${date}`);
      return res.json({ success: true, cleared: result.deletedCount ?? 0, date, mode: 'deleted' });
    }

    const result = await Schedule.updateMany(scope, { $set: { isActive: false } });
    const cleared = result.modifiedCount ?? 0;
    console.log(`[schedule] ${user.id} cleared ${cleared} custom session(s) on ${date} (no notifications sent)`);

    // No notification, by design. See the header.
    res.json({ success: true, cleared, date, mode: 'deactivated' });
  } catch (error: any) {
    console.error('[schedule] clear-date failed:', error);
    res.status(500).json({ error: error.message });
  }
});

router.delete('/:scheduleId', authMiddleware, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'schedule.manage'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    
    const schedule = await Schedule.findOne({ _id: req.params.scheduleId, ...tenantScope() });
    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }

    // ── Retire, don't erase ───────────────────────────────────────────────
    // A weekly slot that has been running for months is not undone by being
    // removed today. Hard-deleting it erased every past occurrence from every
    // historical report — a class that was genuinely taught in July silently
    // stopped having been scheduled. So the default is retirement: the row is
    // deactivated and given an end date, which keeps it out of every live view
    // (they all filter `isActive`) while leaving history intact.
    //
    // `effectiveTo` defaults to TODAY rather than yesterday: on the day of
    // removal we cannot know whether the class had already run. Keeping it
    // risks one explainable "uncovered class" flag that the timeline makes
    // obvious; dropping it would silently delete a lesson the teacher taught
    // this morning. Callers who know better can pass an explicit date.
    //
    // `?hard=true` is the escape hatch for a row created in error, which never
    // ran and should not appear in any report.
    const hard = String(req.query.hard || '') === 'true';
    if (hard) {
      await Schedule.findOneAndDelete({ _id: req.params.scheduleId, ...tenantScope() });
    } else {
      const requested = String(req.query.effectiveTo || '').trim();
      let endDate = new Date();
      if (/^\d{4}-\d{2}-\d{2}$/.test(requested)) {
        const [y, m, d] = requested.split('-').map(Number);
        endDate = new Date(y, m - 1, d);
      }
      endDate.setHours(23, 59, 59, 999);

      schedule.isActive = false;
      // Custom sessions carry their own single date; an end date on them would
      // be noise, and a session removed before its date should simply not count.
      if (schedule.scheduleType === 'regular') {
        schedule.effectiveTo = endDate;
      }
      await schedule.save();
    }

    // Notify about cancellation
    notifyScheduleAudienceByBatches(
      `Class Cancelled: ${schedule.subject}`,
      `The ${schedule.subject} class has been cancelled.`,
      schedule.classLevel,
      getScheduleBatches(schedule)
    ).catch(err => console.error('Cancel notification failed:', err));
    
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================
// SCHEDULE IMAGE IMPORT (AI extraction → review → bulk save)
// ========================
//
// Flow: POST /extract-image (vision read, nothing persisted) → admin reviews/edits
// client-side, calling POST /bulk/validate as they go → POST /bulk (re-validates,
// then Schedule.insertMany + one consolidated notification per affected batch/teacher).
// The existing single-entry POST/PUT above are completely untouched by this section.

const scheduleImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
  fileFilter: (_req: any, file: any, cb: any) => {
    const okTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
    if (okTypes.includes(file.mimetype)) return cb(null, true);
    return cb(new Error('Only image files (PNG/JPEG/WEBP) are allowed'));
  },
});

// The extraction itself (prompt, vision call, structural validation) lives in
// services/schedule/scheduleExtractionService.ts.

// Extract entries from an uploaded schedule photo. Nothing is written to Mongo here.
router.post(
  '/extract-image',
  authMiddleware,
  requireStaffPermission('schedule.manage', 'classes.manage'),
  requireAiPolicySwitch('timetable'),
  aiLimiter,
  uploadLimiter,
  // ── Why the upload middleware is wrapped ──────────────────────────────
  // multer consumes the request STREAM and resumes the chain from the
  // socket's async context, where the AsyncLocalStorage tenant context no
  // longer exists — so without this the handler below runs with no
  // organization and `putTenantFile` refuses the write. `uploadLimiter`
  // ahead of it does the same thing through its Redis socket. The wrapper
  // re-enters the context stashed by `tenantContextMiddleware`, which is the
  // same verified context the request started in — nothing is re-derived and
  // nothing client-supplied is consulted.
  preservingTenantContext(scheduleImageUpload.single('image')),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No image uploaded' });
      }

      // Background job requested (?async=1 or async=true in the form): the
      // photo is staged and a persistent job answers later. If it cannot be
      // staged, the request is served synchronously exactly as before.
      if (wantsAsync(req)) {
        const accepted = await startTimetableJob({
          ownerId: String((req as any).user?.id || (req as any).user?._id || ''),
          orgId: currentOrgId(),
          buffer: req.file.buffer,
          mimeType: req.file.mimetype,
          originalName: req.file.originalname,
          dateHint: req.body?.dateHint,
          idempotencyKey: req.get('Idempotency-Key') || undefined,
        });
        if (accepted) {
          res.setHeader('Location', `/api/schedule/extract-jobs/${accepted.view.jobId}`);
          return res.status(accepted.created ? 202 : 200).json({ success: true, ...accepted.view });
        }
      }

      res.json(await extractScheduleFromImage({
        buffer: req.file.buffer,
        mimeType: req.file.mimetype,
        dateHint: req.body?.dateHint,
      }));
    } catch (error: any) {
      if (error instanceof ScheduleExtractionError) return res.status(error.status).json(error.body);
      if (error instanceof JobRejected) return res.status(error.status).json({ error: error.message, code: error.code });
      console.error('[schedule/extract-image] error:', error);
      res.status(500).json({ error: 'Failed to process the uploaded schedule image.' });
    }
  }
);

// The background form of /extract-image (?async=1). The owner polls until
// `jobState` is completed (the `result` is exactly the synchronous response)
// or failed/cancelled (`error.message` is what to show).
router.get(
  '/extract-jobs/:jobId',
  authMiddleware,
  requireStaffPermission('schedule.manage', 'classes.manage'),
  async (req: Request, res: Response) => {
    try {
      const view = await getTimetableJob(req.params.jobId, String((req as any).user?.id || (req as any).user?._id || ''));
      if (!view) return res.status(404).json({ error: 'No such extraction job.' });
      res.json({ success: true, ...view });
    } catch (error) {
      console.error('[schedule/extract-jobs] read failed:', error);
      res.status(500).json({ error: 'Failed to read the extraction job.' });
    }
  },
);

// Cancel: a waiting job is removed; a running one stops after its current AI call.
router.delete(
  '/extract-jobs/:jobId',
  authMiddleware,
  requireStaffPermission('schedule.manage', 'classes.manage'),
  async (req: Request, res: Response) => {
    try {
      const view = await cancelTimetableJob(req.params.jobId, String((req as any).user?.id || (req as any).user?._id || ''));
      if (!view) return res.status(404).json({ error: 'No such extraction job.' });
      res.json({ success: true, ...view });
    } catch (error) {
      console.error('[schedule/extract-jobs] cancel failed:', error);
      res.status(500).json({ error: 'Failed to cancel the extraction job.' });
    }
  },
);

/**
 * The batches an incoming review-screen entry names, normalized.
 *
 * Accepts both shapes: `batches: []` from the multi-select, and the older
 * single `batch`. Deduped, blanks dropped, order preserved — the first survives
 * into `Schedule.batch` for the many queries that still read it.
 */
function entryBatches(entry: any): string[] {
  const raw = [
    ...(Array.isArray(entry?.batches) ? entry.batches : []),
    entry?.batch,
  ];
  return Array.from(
    new Set(raw.map((b) => String(b ?? '').trim()).filter(Boolean)),
  );
}

/** Re-exported shape for the bulk routes; the engine owns the definition. */
type BulkValidationIssue = ValidationIssue;

/**
 * Shared by /bulk/validate (dry-run) and /bulk (commit). This function now only
 * marshals data — every rule, including the institute's combined-batch policy,
 * is evaluated by scheduleValidator against schedulePolicy.
 */
async function validateBulkEntries(
  date: unknown,
  entries: unknown
): Promise<{ valid: boolean; issues: BulkValidationIssue[] }> {
  const issues: BulkValidationIssue[] = [];
  const dateStr = typeof date === 'string' ? date : '';

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    issues.push({ severity: 'error', rule: 'dateRequired', message: 'A valid schedule date (YYYY-MM-DD) is required.' });
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    issues.push({ severity: 'error', rule: 'entriesRequired', message: 'At least one schedule entry is required.' });
    return { valid: false, issues };
  }

  const sessions: ScheduleSession[] = (entries as any[]).map((entry) => ({
    tempId: entry?.tempId,
    classLevel: String(entry?.classLevel ?? ''),
    batch: String(entry?.batch ?? ''),
    batches: Array.isArray(entry?.batches) ? entry.batches : undefined,
    startTimeSlot: isValidTimeString(entry?.startTimeSlot) ? entry.startTimeSlot : '',
    endTimeSlot: isValidTimeString(entry?.endTimeSlot) ? entry.endTimeSlot : '',
    roomNumber: clampRoomNumber(entry?.roomNumber),
    teacherId: entry?.teacherId || undefined,
    teacherName: entry?.teacherName || undefined,
    needsReview: !!entry?.needsReview,
  }));

  // Existing CUSTOM schedules for this date, fetched once so every entry is
  // compared against an identical DB snapshot (no mid-batch drift) and so the
  // whole check is one query rather than one per row.
  let existing: ScheduleSession[] = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const existingDocs = await Schedule.find({
      scheduleType: 'custom',
      isActive: true,
      date: dateStr,
    })
      .select(CONFLICT_CANDIDATE_FIELDS)
      .lean();
    const { combined: validationSlots } = await timeSlotsForOrg();
    existing = existingDocs.map((doc) => docToSession(validationSlots, doc));
  }

  issues.push(...validateSessionSet(sessions, existing));

  // ── Batch identity, checked against the organization's own records ───────
  // The review screen refuses to submit an unresolved entry, but a client
  // check is a convenience, not a control: this endpoint accepts whatever JSON
  // it is posted. This is what actually makes "the timetable image is not the
  // batch master" true — a name that is not one of the organization's existing
  // batches for that class cannot be written, whatever the caller sends.
  //
  // Skipped without an organization context, where there is no authoritative
  // list to check against; the tenancy layer already refuses the write itself.
  if (currentOrgId()) {
    const { batchRules } = await getStudentBatchConfigFromDatabase();
    issues.push(...checkEntryBatches(entries as any[], batchRules));
  }

  return { valid: !hasBlockingIssue(issues), issues };
}

// Dry-run validation, called live as the admin edits the review screen. Never writes.
router.post('/bulk/validate', authMiddleware, requireStaffPermission('schedule.manage', 'classes.manage'), async (req: Request, res: Response) => {
  try {
    const { date, entries } = req.body || {};
    const result = await validateBulkEntries(date, entries);
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Validation failed' });
  }
});

// Confirm & Save Schedule — the only place a bulk import actually writes to Mongo.
router.post('/bulk', authMiddleware, requireStaffPermission('schedule.manage', 'classes.manage'), invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const { date, entries } = req.body || {};

    const validation = await validateBulkEntries(date, entries);
    if (!validation.valid) {
      return res.status(400).json({ error: 'Validation failed', issues: validation.issues });
    }

    const docs = (entries as any[]).map((entry) => {
      const baseSubject =
        (entry.subject && String(entry.subject).trim()) ||
        `Class ${entry.classLevel}${entry.batch ? ' · ' + entry.batch : ''}`;
      const note = entry.note && String(entry.note).trim();
      // Schema has no dedicated notes field (Phase 1 scope) — fold a short
      // extraction note (e.g. "Extra Class") into the subject rather than a
      // schema change; still fully editable by the admin before saving.
      const subject = note && !baseSubject.includes(note) ? `${baseSubject} — ${note}` : baseSubject;
      return {
      scheduleType: 'custom' as const,
      type: 'class' as const,
      date,
      subject,
      classLevel: entry.classLevel,
      // ── A session may belong to SEVERAL batches ────────────────────────
      // `batches` is the real audience; `batch` is kept as its first element
      // because a great deal of existing code still queries the single field.
      // Both are matched on read — `applyBatchFilter` and
      // `buildStudentClassAudienceClause` already `$or` across the two — so a
      // combined session reaches every selected batch's students.
      batch: entryBatches(entry)[0] || '',
      batches: entryBatches(entry),
      startTimeSlot: entry.startTimeSlot,
      endTimeSlot: entry.endTimeSlot,
      // Non-null: validateBulkEntries already rejected any entry with an invalid room above.
      roomNumber: clampRoomNumber(entry.roomNumber) as number,
      teacherId: entry.teacherId || undefined,
      teacherName: entry.teacherName || undefined,
      createdBy: user.id,
      isActive: true,
      };
    });

    const created = await Schedule.insertMany(docs);

    // One consolidated push per affected batch, and one per affected teacher — never
    // one per row (a day's import can be 20-30+ rows). Fire-and-forget, same convention
    // as the existing single-entry POST/PUT/DELETE routes above.
    const byBatch = new Map<string, { classLevel: string; batch: string; count: number }>();
    const byTeacher = new Map<string, { teacherName: string; count: number }>();

    for (const doc of created) {
      // Every batch the session belongs to, not just the first. Keying on
      // `doc.batch` alone meant the second batch of a combined session was
      // never told its class had been scheduled.
      const docBatches = getScheduleBatches(doc);
      for (const batch of docBatches.length ? docBatches : ['']) {
        const batchKey = `${doc.classLevel}|${batch}`;
        const batchGroup = byBatch.get(batchKey);
        if (batchGroup) batchGroup.count += 1;
        else byBatch.set(batchKey, { classLevel: doc.classLevel, batch, count: 1 });
      }

      if (doc.teacherId) {
        const teacherGroup = byTeacher.get(doc.teacherId);
        if (teacherGroup) teacherGroup.count += 1;
        else byTeacher.set(doc.teacherId, { teacherName: doc.teacherName || 'Teacher', count: 1 });
      }
    }

    const dateLabel = new Date(date).toLocaleDateString('en-IN');

    byBatch.forEach((group) => {
      notifyScheduleAudienceByBatches(
        'Schedule Updated',
        `${group.count} class${group.count > 1 ? 'es' : ''} scheduled for you on ${dateLabel}.`,
        group.classLevel,
        group.batch ? [group.batch] : []
      ).catch((err) => console.error('Bulk schedule notification failed:', err));
    });
    byTeacher.forEach((info, teacherId) => {
      sendTeacherNotification(
        teacherId,
        'Schedule Updated',
        `You have ${info.count} class${info.count > 1 ? 'es' : ''} on ${dateLabel}.`
      ).catch((err) => console.error('Bulk teacher notification failed:', err));
    });

    res.status(201).json({
      created,
      counts: {
        created: created.length,
        studentsNotified: byBatch.size,
        teachersNotified: byTeacher.size,
      },
    });
  } catch (error: any) {
    console.error('[schedule/bulk] error:', error);
    res.status(500).json({ error: error.message || 'Failed to save schedule' });
  }
});

export default router;
