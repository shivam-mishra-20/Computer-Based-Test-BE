/**
 * Operator alerts from the AI gateway: a provider down, a model retired, a key
 * rejected, a quota exhausted, grading failing repeatedly, jobs stalled.
 *
 * `tenantScoped: false`: these describe the shared AI infrastructure, not any
 * one organization's data. Messages are redacted before they are written.
 */
import mongoose, { Schema, Document } from 'mongoose';

export interface IAiAlert extends Document {
  kind: string;
  route?: string;
  message: string;
  at: Date;
  acknowledgedAt?: Date;
}

const aiAlertSchema = new Schema<IAiAlert>(
  {
    kind: { type: String, required: true, index: true },
    route: { type: String },
    message: { type: String, required: true },
    // No `index: true` here: the TTL index below IS the index on `at`. Both
    // together asked MongoDB for two indexes on one key with different
    // options, the second was refused, and alerts never expired.
    at: { type: Date, required: true },
    acknowledgedAt: { type: Date },
  },
  { timestamps: false, tenantScoped: false } as never,
);

aiAlertSchema.index({ at: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

export default mongoose.model<IAiAlert>('AiAlert', aiAlertSchema);
