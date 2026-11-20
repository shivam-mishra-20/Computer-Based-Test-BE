/**
 * Normalized AI failures.
 *
 * Every provider error is mapped onto one of these codes before it leaves the
 * gateway. The code decides what happens next:
 *
 *   retry     — the SAME route may be asked again (bounded, with backoff)
 *   failover  — the NEXT approved provider may be asked
 *   neither   — the request itself is the problem; asking anyone again is waste
 *
 * The message is written for the teacher or admin who reads it. The provider's
 * raw body goes to the server log, after `redactSecrets`.
 *
 * History: on 2026-10-07 NVIDIA retired the configured models; every request
 * answered 410, was retried anyway, and teachers read
 * `410 {"type":"about:blank","title":"Gone"}` as the reason their paper failed.
 */

export type AiErrorCode =
  | 'INVALID_API_KEY'
  | 'MODEL_NOT_FOUND'
  | 'MODEL_RETIRED'
  | 'RATE_LIMITED'
  | 'QUOTA_EXHAUSTED'
  | 'PROVIDER_UNAVAILABLE'
  | 'TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'SCHEMA_VALIDATION_FAILED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'SUBSCRIPTION_LIMIT_REACHED'
  | 'INVALID_REQUEST'
  | 'PAID_MODEL_BLOCKED';

interface CodePolicy {
  retry: boolean;
  failover: boolean;
  /** Counts against the route's circuit breaker. */
  breaker: 'none' | 'transient' | 'permanent';
  /** HTTP status the gateway's own API answers with. */
  httpStatus: number;
  message: string;
}

const POLICY: Record<AiErrorCode, CodePolicy> = {
  INVALID_API_KEY: {
    retry: false, failover: true, breaker: 'permanent', httpStatus: 503,
    message: 'AI is unavailable: the AI provider rejected the server credentials. An administrator needs to check the AI API keys.',
  },
  MODEL_NOT_FOUND: {
    retry: false, failover: true, breaker: 'permanent', httpStatus: 503,
    message: 'AI is unavailable: the configured AI model is not offered by the provider. An administrator needs to update the AI model settings.',
  },
  MODEL_RETIRED: {
    retry: false, failover: true, breaker: 'permanent', httpStatus: 503,
    message: 'AI is unavailable: the configured AI model has been retired by the provider. An administrator needs to update the AI model settings.',
  },
  RATE_LIMITED: {
    retry: true, failover: true, breaker: 'none', httpStatus: 429,
    message: 'The AI service is busy right now. Please try again in a few minutes.',
  },
  // Not a breaker event: an exhausted allowance is not a broken route. The
  // shared limiter's cooldown (rateLimiter.cooldown) already holds the route
  // until the provider's reset, and reports how long — so queued work DEFERS.
  // As a 'permanent' breaker event (until 2026-11-17) it opened the route for
  // 15 minutes and every job in that window failed as "unavailable" (load test).
  QUOTA_EXHAUSTED: {
    retry: false, failover: true, breaker: 'none', httpStatus: 429,
    message: "Today's free AI capacity has been used up. Your request was not charged; please try again later.",
  },
  PROVIDER_UNAVAILABLE: {
    retry: true, failover: true, breaker: 'transient', httpStatus: 503,
    message: 'The AI service is temporarily unavailable. Please try again shortly.',
  },
  TIMEOUT: {
    retry: false, failover: true, breaker: 'transient', httpStatus: 504,
    message: 'The AI service took too long to answer. Please try again.',
  },
  INVALID_RESPONSE: {
    retry: true, failover: true, breaker: 'none', httpStatus: 502,
    message: 'The AI service returned an answer that could not be read. Please try again.',
  },
  SCHEMA_VALIDATION_FAILED: {
    retry: true, failover: true, breaker: 'none', httpStatus: 502,
    message: 'The AI answer was incomplete. Please try again.',
  },
  UNSUPPORTED_CAPABILITY: {
    retry: false, failover: false, breaker: 'none', httpStatus: 503,
    message: 'No approved AI model can handle this request (for example, image reading is not configured).',
  },
  SUBSCRIPTION_LIMIT_REACHED: {
    retry: false, failover: false, breaker: 'none', httpStatus: 402,
    message: "Your institute's AI allowance for this period has been used.",
  },
  INVALID_REQUEST: {
    retry: false, failover: true, breaker: 'none', httpStatus: 400,
    message: 'The AI service could not process this request (it may be too large).',
  },
  PAID_MODEL_BLOCKED: {
    retry: false, failover: true, breaker: 'permanent', httpStatus: 503,
    message: 'AI is unavailable: the configured model would incur charges, which this platform does not allow.',
  },
};

export class AiError extends Error {
  readonly code: AiErrorCode;
  /** Provider HTTP status, when there was one. */
  readonly status?: number;
  readonly provider?: string;
  readonly model?: string;
  /** Provider-requested wait (Retry-After / reset headers), ms. */
  readonly retryAfterMs?: number;
  /** Redacted provider detail for logs. Never shown to end users. */
  readonly detail?: string;
  /**
   * No request was sent: every route's circuit was open after a provider
   * OUTAGE. `retryAfterMs` says when the first one may be probed again, so
   * queued work waits for it instead of spending its attempts.
   */
  readonly circuitOpen?: boolean;

  constructor(
    code: AiErrorCode,
    opts: { status?: number; provider?: string; model?: string; retryAfterMs?: number; detail?: string; message?: string; circuitOpen?: boolean } = {},
  ) {
    super(opts.message || POLICY[code].message);
    this.name = 'AiError';
    this.code = code;
    this.status = opts.status;
    this.provider = opts.provider;
    this.model = opts.model;
    this.retryAfterMs = opts.retryAfterMs;
    this.circuitOpen = opts.circuitOpen;
    this.detail = opts.detail ? redactSecrets(opts.detail).slice(0, 500) : undefined;
  }

  get retryable(): boolean {
    return POLICY[this.code].retry;
  }
  get failover(): boolean {
    return POLICY[this.code].failover;
  }
  get breakerEffect(): CodePolicy['breaker'] {
    return POLICY[this.code].breaker;
  }
  get httpStatus(): number {
    return POLICY[this.code].httpStatus;
  }
}

/** Back-compat name: callers written against the 2026-10-31 audit fix. */
export const AiProviderError = AiError;

export function userMessageFor(code: AiErrorCode): string {
  return POLICY[code].message;
}

/** Remove anything that looks like a credential before it reaches a log. */
export function redactSecrets(text: string): string {
  return String(text ?? '')
    .replace(/gsk_[A-Za-z0-9]{10,}/g, 'gsk_[redacted]')
    .replace(/sk-or-[A-Za-z0-9-]{10,}/g, 'sk-or-[redacted]')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-[redacted]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza[redacted]')
    .replace(/nvapi-[A-Za-z0-9_-]{10,}/g, 'nvapi-[redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|key|token)["'=:\s]+)[A-Za-z0-9._-]{16,}/gi, '$1[redacted]');
}

/** Parse Retry-After (seconds or HTTP date) and Groq-style "1m26.4s" resets. */
export function parseDelayMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const v = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const m = v.match(/^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/);
  if (m && m[0]) {
    const [, h, min, s, ms] = m;
    return Math.round((Number(h || 0) * 3600 + Number(min || 0) * 60 + Number(s || 0)) * 1000 + Number(ms || 0));
  }
  const date = Date.parse(v);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/** Map an HTTP failure from a provider onto a code. */
export function classifyHttpFailure(
  status: number,
  body: string,
  ctx: { provider: string; model: string; retryAfter?: string | null },
): AiError {
  const text = String(body || '');
  const lower = text.toLowerCase();
  const base = { status, provider: ctx.provider, model: ctx.model, detail: text, retryAfterMs: parseDelayMs(ctx.retryAfter) };
  if (status === 401) return new AiError('INVALID_API_KEY', base);
  if (status === 402) return new AiError('PAID_MODEL_BLOCKED', base);
  if (status === 403) {
    return /api[\s_-]?key|unauthori[sz]ed|invalid.*(key|token)|permission denied for key/.test(lower)
      ? new AiError('INVALID_API_KEY', base)
      : new AiError('MODEL_NOT_FOUND', base);
  }
  if (status === 404) return new AiError(/decommission|deprecat|retired|end of life/.test(lower) ? 'MODEL_RETIRED' : 'MODEL_NOT_FOUND', base);
  if (status === 410) return new AiError('MODEL_RETIRED', base);
  if (status === 408) return new AiError('TIMEOUT', base);
  if (status === 413 || status === 422) return new AiError('INVALID_REQUEST', base);
  if (status === 400) {
    // Groq's JSON mode rejects a reply that is not valid JSON with a 400.
    if (/json_validate_failed|failed to generate json/.test(lower)) return new AiError('INVALID_RESPONSE', base);
    if (/decommission|deprecat|retired|no longer (supported|available)/.test(lower)) return new AiError('MODEL_RETIRED', base);
    if (/model.*(not found|does not exist|not exist)|unknown model|invalid model/.test(lower)) return new AiError('MODEL_NOT_FOUND', base);
    if (/image|vision|multimodal|modalit/.test(lower) && /not support|unsupported/.test(lower)) {
      return new AiError('UNSUPPORTED_CAPABILITY', base);
    }
    return new AiError('INVALID_REQUEST', base);
  }
  if (status === 429) {
    return /per day|daily|rpd|tokens per day|tpd|quota|free-models-per-day|credits/.test(lower)
      ? new AiError('QUOTA_EXHAUSTED', base)
      : new AiError('RATE_LIMITED', base);
  }
  if (status >= 500) return new AiError('PROVIDER_UNAVAILABLE', base);
  return new AiError('INVALID_REQUEST', base);
}

/**
 * Asking again cannot help. Used by job runners (BullMQ, runBatch, pipeline
 * stages) to stop re-running a job that will fail identically.
 */
/**
 * How long queued work should wait before trying again, when the failure is
 * one that waiting fixes: AI capacity (rate limit, daily allowance) or every
 * route circuit-open after an outage. null = not a waiting matter.
 */
export function deferralFor(err: unknown): number | null {
  if (!(err instanceof AiError)) return null;
  if (err.code === 'RATE_LIMITED') return err.retryAfterMs ?? 60_000;
  if (err.code === 'QUOTA_EXHAUSTED') return err.retryAfterMs ?? 3_600_000;
  if (err.code === 'PROVIDER_UNAVAILABLE' && err.circuitOpen) return err.retryAfterMs ?? 60_000;
  return null;
}

export function isPermanentProviderFailure(err: unknown): boolean {
  if (err instanceof AiError) {
    // QUOTA_EXHAUSTED is temporary (the allowance resets): never "permanent".
    return !err.retryable && !['RATE_LIMITED', 'QUOTA_EXHAUSTED', 'TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(err.code);
  }
  const status = Number((err as { status?: unknown })?.status);
  return Number.isInteger(status) && status >= 400 && status < 500 && ![408, 409, 429].includes(status);
}

/** Wrap anything thrown inside the gateway as an AiError. */
export function toAiError(err: unknown, ctx: { provider?: string; model?: string } = {}): AiError {
  if (err instanceof AiError) return err;
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string } };
  const name = String(e?.name || '');
  const msg = String(e?.message || err);
  if (name === 'AbortError' || name === 'TimeoutError' || /timed? ?out|aborted/i.test(msg)) {
    return new AiError('TIMEOUT', { ...ctx, detail: msg });
  }
  return new AiError('PROVIDER_UNAVAILABLE', { ...ctx, detail: `${name}: ${msg}` });
}
