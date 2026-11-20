/**
 * One weekly progress summary for one parent about one verified ward.
 *
 * `facts` are computed in code from the official records (attendance, results
 * the teacher PUBLISHED that week); the AI only words them, and its wording is
 * rejected if it states a number the facts do not contain. The unique index
 * (org, parent, student, week) is what makes a second delivery impossible.
 */
import mongoose, { Document, Schema, Types } from 'mongoose';

export type ParentSummaryStatus = 'draft' | 'delivered' | 'skipped' | 'failed';

export interface IParentSummary extends Document {
  parentId: Types.ObjectId;
  studentId: Types.ObjectId;
  weekStart: Date;
  weekEnd: Date;
  facts: Record<string, unknown>;
  headline: string;
  text: string;
  nextSteps: string[];
  /** 'ai' when a model worded it; 'template' when written from the facts alone. */
  wording: 'ai' | 'template';
  status: ParentSummaryStatus;
  skipReason?: string;
  provider?: string;
  modelId?: string;
  promptVersion?: string;
  approvedBy?: Types.ObjectId;
  deliveredAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const parentSummarySchema = new Schema<IParentSummary>(
  {
    parentId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    weekStart: { type: Date, required: true },
    weekEnd: { type: Date, required: true },
    facts: { type: Schema.Types.Mixed, required: true },
    headline: { type: String, maxlength: 200, default: '' },
    text: { type: String, maxlength: 3000, default: '' },
    nextSteps: [{ type: String, maxlength: 300 }],
    wording: { type: String, enum: ['ai', 'template'], required: true },
    status: { type: String, enum: ['draft', 'delivered', 'skipped', 'failed'], required: true, index: true },
    skipReason: { type: String, maxlength: 300 },
    provider: { type: String },
    modelId: { type: String },
    promptVersion: { type: String },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deliveredAt: { type: Date },
  },
  { timestamps: true },
);

parentSummarySchema.index({ orgId: 1, parentId: 1, studentId: 1, weekStart: 1 } as never, { unique: true });
parentSummarySchema.index({ orgId: 1, weekStart: -1, status: 1 } as never);

export default mongoose.model<IParentSummary>('ParentSummary', parentSummarySchema);
