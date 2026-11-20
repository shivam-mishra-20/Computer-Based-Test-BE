/**
 * A cached, teacher-checked explanation for one question.
 *
 * Generated ONCE, reviewed by a teacher, then served to every eligible student
 * — no student ever waits on (or spends quota for) a fresh generation when an
 * approved one exists.
 *
 * Cache identity = organization (tenancy plugin) + questionId + questionVersion
 * + language + curriculum. `questionVersion` is a hash of the question's
 * text, options and answer key, so editing the question changes the version:
 * the old explanation is never served for the new wording (it shows as STALE
 * to staff). Explanations are never shared across organizations.
 */
import mongoose, { Document, Schema, Types } from 'mongoose';

export type ExplanationStatus = 'queued' | 'processing' | 'pending_review' | 'approved' | 'rejected' | 'failed';

export interface IQuestionExplanation extends Document {
  questionId: string;
  classLevel: string;
  questionVersion: string;
  language: string;
  curriculum: string;
  subject?: string;
  chapter?: string;
  status: ExplanationStatus;
  round: number;
  /** The AI draft. */
  draft?: { text: string; keyConcept?: string; steps?: string[]; commonMistakes?: string[] };
  /** What students see — only ever set by a teacher's approval. */
  approved?: { text: string; keyConcept?: string; steps?: string[] };
  provider?: string;
  modelId?: string;
  promptVersion?: string;
  failureCode?: string;
  failureMessage?: string;
  createdBy: Types.ObjectId;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  usageCount: number;
  history: { at: Date; action: string; by?: Types.ObjectId; note?: string }[];
  createdAt: Date;
  updatedAt: Date;
}

const textBlock = { type: String, maxlength: 8000 };

const questionExplanationSchema = new Schema<IQuestionExplanation>(
  {
    questionId: { type: String, required: true },
    classLevel: { type: String, required: true },
    questionVersion: { type: String, required: true },
    language: { type: String, required: true, default: 'en' },
    curriculum: { type: String, required: true, default: 'default' },
    subject: { type: String, maxlength: 120 },
    chapter: { type: String, maxlength: 200 },
    status: {
      type: String,
      enum: ['queued', 'processing', 'pending_review', 'approved', 'rejected', 'failed'],
      required: true,
      index: true,
    },
    round: { type: Number, default: 1 },
    draft: {
      type: { text: textBlock, keyConcept: { type: String, maxlength: 500 }, steps: [textBlock], commonMistakes: [{ type: String, maxlength: 500 }] },
      required: false,
      _id: false,
    },
    approved: {
      type: { text: textBlock, keyConcept: { type: String, maxlength: 500 }, steps: [textBlock] },
      required: false,
      _id: false,
    },
    provider: { type: String },
    modelId: { type: String },
    promptVersion: { type: String },
    failureCode: { type: String },
    failureMessage: { type: String, maxlength: 500 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    usageCount: { type: Number, default: 0 },
    history: [
      { at: { type: Date, required: true }, action: { type: String, required: true }, by: { type: Schema.Types.ObjectId, ref: 'User' }, note: { type: String, maxlength: 300 }, _id: false },
    ],
  },
  { timestamps: true },
);

// The cache key. orgId is added to every document by the tenancy plugin.
questionExplanationSchema.index({ orgId: 1, questionId: 1, questionVersion: 1, language: 1, curriculum: 1 } as never, { unique: true });
questionExplanationSchema.index({ orgId: 1, status: 1, updatedAt: -1 } as never);

export default mongoose.model<IQuestionExplanation>('QuestionExplanation', questionExplanationSchema);
