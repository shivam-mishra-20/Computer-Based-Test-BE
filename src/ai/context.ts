/**
 * Who an AI call is for, without threading it through every function.
 *
 * Routes and job processors open a context (`runWithAiContext`); everything the
 * gateway does inside it — usage metering, logs, per-user fairness — reads it.
 * The ORGANIZATION is not stored here: it comes from the tenant context, which
 * already has strict rules about where it may come from.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { AiFeatureKey } from './types';

export interface AiCallContext {
  feature?: AiFeatureKey;
  userId?: string;
  /** Job or request id, for joining usage rows to the work they served. */
  ref?: string;
}

const storage = new AsyncLocalStorage<AiCallContext>();

export function runWithAiContext<T>(ctx: AiCallContext, fn: () => T): T {
  const parent = storage.getStore() || {};
  return storage.run({ ...parent, ...ctx }, fn);
}

export function currentAiContext(): AiCallContext {
  return storage.getStore() || {};
}
