/**
 * One row per AI model call: who, for which feature, on which provider/model,
 * and how many tokens.
 *
 * This is the TOKEN ledger. The plan's request allowance (`aiGenerationsMonthly`)
 * is still counted by core/subscriptions/usage with its own atomic
 * reservations; this collection is what the admin usage page breaks down by
 * feature, user, provider and model, and what proves every call cost nothing.
 *
 * Tenant-scoped: `orgId` is stamped by the tenancy plugin from the request or
 * job context. A call with no organization (legacy realm) is recorded without
 * one — it never borrows another organization's id.
 */
import mongoose, { Schema, Document, Types } from 'mongoose';

export interface IAiUsageEvent extends Document {
  userId?: Types.ObjectId;
  feature: string;
  provider: string;
  modelId: string;
  task?: string;
  label?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  latencyMs: number;
  ok: boolean;
  errorCode?: string;
  failover: boolean;
  ref?: string;
  /** Billing period, YYYY-MM (UTC). */
  period: string;
  createdAt: Date;
}

const aiUsageEventSchema = new Schema<IAiUsageEvent>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    feature: { type: String, required: true, default: 'other' },
    provider: { type: String, required: true },
    modelId: { type: String, required: true },
    task: { type: String },
    label: { type: String },
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 },
    totalTokens: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 },
    latencyMs: { type: Number, default: 0 },
    ok: { type: Boolean, required: true },
    errorCode: { type: String },
    failover: { type: Boolean, default: false },
    ref: { type: String },
    period: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

aiUsageEventSchema.index({ orgId: 1, period: 1, feature: 1 } as never);
aiUsageEventSchema.index({ orgId: 1, period: 1, provider: 1 } as never);
// Thirteen months: one full billing year plus the month being disputed.
aiUsageEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 400 * 24 * 3600 });

export default mongoose.model<IAiUsageEvent>('AiUsageEvent', aiUsageEventSchema);
