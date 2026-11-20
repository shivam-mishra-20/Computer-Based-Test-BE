/**
 * May this organization use this AI feature right now?
 *
 * Three layers, all server-side (hiding a button is not enforcing anything):
 *
 *   1. PLAN     the organization's entitlement includes the `ai` module.
 *   2. POLICY   the institute has not switched the feature off
 *               (OrgPolicy.ai.disabledFeatures — admins can only narrow).
 *   1b. STATUS  the subscription is active (an expired / suspended one is
 *               read-only: no new AI work starts).
 *   3. METER    the monthly allowance (`aiGenerationsMonthly`) is reserved
 *               separately, per request or per job, by core/subscriptions/usage.
 *
 * ── No organization context ─────────────────────────────────────────────────
 * Follows requireModule's existing, explicit legacy rule: a request in the
 * legacy realm (no organization) is the platform's own deployment and is not
 * refused by plan modules. It never borrows another organization's entitlement.
 */
import type { NextFunction, Request, Response } from 'express';
import { currentOrgId } from '../tenancy/context';
import { getEntitlement } from '../entitlements/resolve';
import type { AiFeatureKey } from '../../ai/types';

export const AI_FEATURES: Record<Exclude<AiFeatureKey, 'other' | 'question_generation' | 'marks_analysis'>, string> = {
  grading: 'AI grading suggestions',
  question_paper: 'AI question papers',
  ppt: 'AI lecture PPT',
  doubt_tutor: 'Doubt Tutor',
  ai_solve: 'AI Solve',
  smart_import: 'Smart Import',
  timetable: 'Timetable extraction',
  explanations: 'AI explanations',
  parent_summary: 'Weekly parent summaries',
};

export type AiFeatureRefusal = { code: 'MODULE_NOT_ENABLED' | 'AI_FEATURE_DISABLED' | 'SUBSCRIPTION_READ_ONLY'; message: string };

export async function aiFeatureRefusal(orgId: string | null | undefined, feature: AiFeatureKey): Promise<AiFeatureRefusal | null> {
  if (!orgId) return null; // legacy realm — see header
  try {
    const entitlement = await getEntitlement(orgId);
    if (!entitlement.modules.includes('ai')) {
      return { code: 'MODULE_NOT_ENABLED', message: "AI is not included in your institute's plan." };
    }
    // An expired / suspended subscription is read-only. Students may still
    // SUBMIT (attempts are allow-listed so nobody is cut off mid-exam), but no
    // new AI work starts on it — the teacher marks by hand until renewal.
    if (entitlement.writable === false) {
      return { code: 'SUBSCRIPTION_READ_ONLY', message: "Your institute's subscription is not active, so AI features are paused until it is renewed." };
    }
  } catch (error) {
    // Same fail-open rule as requireModule: an entitlement outage must not
    // become a platform outage. The meter still bounds volume.
    console.error(`[aiFeature] entitlement resolution failed for ${orgId}; allowing:`, (error as Error).message);
  }
  return aiPolicyRefusal(orgId, feature);
}

/**
 * The institute's OWN switch only (layer 2, OrgPolicy.ai.disabledFeatures).
 *
 * For AI features whose plan gate is something else and must stay so:
 * timetable extraction and Smart Import predate the `ai` module and are sold
 * with the schedule and question-import modules; PPT, question papers and AI
 * Solve already pass requireModule('ai') + the meter on their routes. Until
 * 2026-11-03 those five switches were shown to admins and enforced nowhere —
 * turning one off changed nothing. This makes them true without moving a
 * single feature between plans.
 */
export async function aiPolicyRefusal(orgId: string | null | undefined, feature: AiFeatureKey): Promise<AiFeatureRefusal | null> {
  if (!orgId) return null; // legacy realm — see header
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const OrgPolicy = require('../../models/OrgPolicy').default;
    const policy = await OrgPolicy.findOne({ orgId }).select('ai').lean();
    const disabled: string[] = policy?.ai?.disabledFeatures || [];
    if (disabled.includes(feature)) {
      return {
        code: 'AI_FEATURE_DISABLED',
        message: `${AI_FEATURES[feature as keyof typeof AI_FEATURES] || 'This AI feature'} is turned off for your institute.`,
      };
    }
  } catch (error) {
    console.error(`[aiFeature] policy read failed for ${orgId}:`, (error as Error).message);
  }
  return null;
}

/** Route gate: plan module + institute policy for one AI feature. */
export function requireAiFeature(feature: AiFeatureKey) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const refusal = await aiFeatureRefusal(currentOrgId(), feature);
    if (refusal) return res.status(403).json({ success: false, ...refusal, feature });
    return next();
  };
}

/** Route gate: the institute's own switch only (see aiPolicyRefusal). */
export function requireAiPolicySwitch(feature: AiFeatureKey) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const refusal = await aiPolicyRefusal(currentOrgId(), feature);
    // `error` too: the schedule and import screens read that field.
    if (refusal) return res.status(403).json({ success: false, ...refusal, error: refusal.message, feature });
    return next();
  };
}
