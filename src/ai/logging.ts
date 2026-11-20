/**
 * One structured line per AI call, plus a row in the token ledger
 * (AiUsageEvent) when a database is connected.
 *
 * Nothing here ever logs a prompt, an answer, or a credential: only sizes,
 * timings, codes and the (redacted) provider error detail.
 */
import { currentAiContext } from './context';
import { redactSecrets } from './errors';
import type { AiFeatureKey, Usage } from './types';

export interface AICallLog {
  provider: string;
  model: string;
  label?: string;
  task?: string;
  feature?: AiFeatureKey;
  latencyMs: number;
  usage?: Usage;
  retries?: number;
  ok: boolean;
  /** Served by the secondary provider. */
  fellBack?: boolean;
  errorCode?: string;
  error?: string;
  costUsd?: number;
}

/** Every routed model is zero-priced; a provider-reported cost is passed through. */
export function estimateCostUSD(_provider: string, _usage?: Usage, reported?: number): number {
  return reported && reported > 0 ? reported : 0;
}

export function logAICall(entry: AICallLog): void {
  const ctx = currentAiContext();
  const feature = entry.feature || ctx.feature || 'other';
  const parts = [
    `[AI]`,
    entry.ok ? 'ok' : 'ERR',
    `provider=${entry.provider}`,
    `model=${entry.model}`,
    `feature=${feature}`,
    entry.label ? `label=${entry.label}` : '',
    `latency=${entry.latencyMs}ms`,
    entry.usage ? `tokens=${entry.usage.promptTokens}+${entry.usage.completionTokens}=${entry.usage.totalTokens}` : '',
    entry.retries ? `retries=${entry.retries}` : '',
    entry.fellBack ? 'failover=1' : '',
    entry.errorCode ? `code=${entry.errorCode}` : '',
    entry.error ? `error=${redactSecrets(entry.error).slice(0, 180)}` : '',
  ].filter(Boolean);
  const line = parts.join(' ');
  if (entry.ok) console.log(line);
  else console.warn(line);

  recordUsage(entry, feature, ctx.userId, ctx.ref);
}

function recordUsage(entry: AICallLog, feature: string, userId?: string, ref?: string): void {
  try {
    // Lazy, and only with a live connection: the gateway runs in scripts and
    // tests that have no database, and a model must compile after tenancy.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mongoose = require('mongoose');
    if (mongoose.connection?.readyState !== 1) return;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const AiUsageEvent = require('../models/AiUsageEvent').default;
    const now = new Date();
    AiUsageEvent.create({
      userId: userId && mongoose.Types.ObjectId.isValid(userId) ? userId : undefined,
      feature,
      provider: entry.provider,
      modelId: entry.model,
      task: entry.task,
      label: entry.label,
      promptTokens: entry.usage?.promptTokens || 0,
      completionTokens: entry.usage?.completionTokens || 0,
      totalTokens: entry.usage?.totalTokens || 0,
      costUsd: estimateCostUSD(entry.provider, entry.usage, entry.costUsd),
      latencyMs: entry.latencyMs,
      ok: entry.ok,
      errorCode: entry.errorCode,
      failover: !!entry.fellBack,
      ref,
      period: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`,
    }).catch(() => undefined);
  } catch {
    /* the ledger is best-effort; the log line above is the floor */
  }
}
