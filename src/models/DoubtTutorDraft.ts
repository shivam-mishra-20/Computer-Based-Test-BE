/**
 * An AI tutor's DRAFT reply to a student's doubt — progressive hints, never
 * the final answer — waiting for a teacher.
 *
 * ── Why a separate collection ───────────────────────────────────────────────
 * Doubt documents travel whole: the detail endpoint, the inbox lists and the
 * socket broadcasts all send the full thread to the STUDENT. A draft stored on
 * the Doubt would reach the student through any of those paths before a
 * teacher saw it. Here it only leaves through /api/doubt-tutor, which shows
 * content to staff and nothing but a status to the student. Only an approved
 * reply becomes a message in the thread.
 */
import mongoose, { Document, Schema, Types } from 'mongoose';

export type TutorDraftStatus = 'queued' | 'processing' | 'pending_review' | 'approved' | 'rejected' | 'failed';

export interface IDoubtTutorDraft extends Document {
  doubtId: Types.ObjectId;
  studentId: Types.ObjectId;
  /** The student message this answers. */
  messageId: string;
  round: number;
  status: TutorDraftStatus;
  requestedBy: Types.ObjectId;
  /** What the AI read: typed text, plus any transcription of attached images. */
  questionText?: string;
  readFromImage?: boolean;
  subject?: string;
  chapter?: string;
  topic?: string;
  concept?: string;
  hints: string[];
  /** For the TEACHER's check only. Never sent to a student, never posted. */
  teacherOnlyAnswer?: string;
  /** A hint appears to contain the final answer — the teacher is warned. */
  answerLeakSuspected?: boolean;
  provider?: string;
  modelId?: string;
  promptVersion?: string;
  failureCode?: string;
  failureMessage?: string;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  /** Hints as the teacher approved them (possibly edited). */
  finalHints?: string[];
  teacherNote?: string;
  /** The doubt message the approved reply became. */
  postedMessageId?: string;
  history: { at: Date; action: string; by?: Types.ObjectId; note?: string }[];
  createdAt: Date;
  updatedAt: Date;
}

const doubtTutorDraftSchema = new Schema<IDoubtTutorDraft>(
  {
    doubtId: { type: Schema.Types.ObjectId, ref: 'Doubt', required: true, index: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    messageId: { type: String, required: true },
    round: { type: Number, default: 1 },
    status: {
      type: String,
      enum: ['queued', 'processing', 'pending_review', 'approved', 'rejected', 'failed'],
      required: true,
      index: true,
    },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    questionText: { type: String, maxlength: 8000 },
    readFromImage: { type: Boolean },
    subject: { type: String, maxlength: 120 },
    chapter: { type: String, maxlength: 200 },
    topic: { type: String, maxlength: 200 },
    concept: { type: String, maxlength: 500 },
    hints: [{ type: String, maxlength: 1500 }],
    teacherOnlyAnswer: { type: String, maxlength: 1500 },
    answerLeakSuspected: { type: Boolean },
    provider: { type: String },
    modelId: { type: String },
    promptVersion: { type: String },
    failureCode: { type: String },
    failureMessage: { type: String, maxlength: 500 },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    finalHints: [{ type: String, maxlength: 1500 }],
    teacherNote: { type: String, maxlength: 1000 },
    postedMessageId: { type: String },
    history: [
      {
        at: { type: Date, required: true },
        action: { type: String, required: true },
        by: { type: Schema.Types.ObjectId, ref: 'User' },
        note: { type: String, maxlength: 300 },
        _id: false,
      },
    ],
  },
  { timestamps: true },
);

// One draft per student message per round: a double tap cannot create two.
doubtTutorDraftSchema.index({ doubtId: 1, messageId: 1, round: 1 }, { unique: true });
doubtTutorDraftSchema.index({ status: 1, updatedAt: -1 });

export default mongoose.model<IDoubtTutorDraft>('DoubtTutorDraft', doubtTutorDraftSchema);
