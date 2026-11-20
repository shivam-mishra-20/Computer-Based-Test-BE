/**
 * A suggested subject/chapter/topic for a question that has none — produced
 * when "Why you lost marks" meets an unclassified question. Teacher-verifiable:
 * the question's own tags change only when a teacher approves.
 */
import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IQuestionTagSuggestion extends Document {
  questionId: string;
  classLevel: string;
  questionText: string;
  status: 'queued' | 'pending_review' | 'approved' | 'rejected' | 'failed';
  suggested?: { subject?: string; chapter?: string; topic?: string };
  applied?: { subject?: string; chapter?: string; topic?: string };
  provider?: string;
  modelId?: string;
  failureCode?: string;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const tags = { type: { subject: String, chapter: String, topic: String }, required: false, _id: false };

const questionTagSuggestionSchema = new Schema<IQuestionTagSuggestion>(
  {
    questionId: { type: String, required: true },
    classLevel: { type: String, required: true },
    questionText: { type: String, maxlength: 2000, default: '' },
    status: { type: String, enum: ['queued', 'pending_review', 'approved', 'rejected', 'failed'], required: true, index: true },
    suggested: tags,
    applied: tags,
    provider: { type: String },
    modelId: { type: String },
    failureCode: { type: String },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
  },
  { timestamps: true },
);

// One suggestion per question per organization (orgId from the tenancy plugin).
questionTagSuggestionSchema.index({ orgId: 1, questionId: 1 } as never, { unique: true });

export default mongoose.model<IQuestionTagSuggestion>('QuestionTagSuggestion', questionTagSuggestionSchema);
