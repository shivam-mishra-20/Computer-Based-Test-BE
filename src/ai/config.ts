/**
 * Central AI configuration — single source of truth, fully env-driven.
 *
 * Three providers sit behind the gateway: Groq, OpenRouter and Gemini. Which
 * models they may serve is NOT decided here: a configured model id must also be
 * in the verified allowlist (modelRegistry.ts), or the router refuses it. Env
 * picks among approved models; it can never approve one.
 *
 * NVIDIA NIM and Ollama were removed on 2026-10-31 (see NVIDIA_MIGRATION.md
 * for the history). NVIDIA retired the configured models twice in four months
 * and its replacements hung; Ollama was never deployed anywhere.
 */
import dotenv from 'dotenv';

dotenv.config();

function str(v: string | undefined, fallback: string): string {
  const s = (v ?? '').trim();
  return s.length ? s : fallback;
}
function int(v: string | undefined, fallback: number): number {
  const n = parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}
function num(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : fallback;
}
function bool(v: string | undefined, fallback: boolean): boolean {
  const s = (v ?? '').trim().toLowerCase();
  if (!s) return fallback;
  return s === 'true' || s === '1' || s === 'on' || s === 'yes';
}

export type ProviderName = 'groq' | 'openrouter' | 'gemini';
export const PROVIDER_NAMES: ProviderName[] = ['groq', 'openrouter', 'gemini'];

/** What a call needs, not which model serves it. */
export type AiTask = 'generation' | 'fast' | 'vision';

export interface ProviderLimits {
  /** Requests per minute this gateway allows itself. 0 = no internal cap. */
  rpm: number;
  /** Tokens per minute (prompt + completion estimate). 0 = no internal cap. */
  tpm: number;
  /** Requests per UTC day. 0 = no internal cap. */
  rpd: number;
  /** Tokens per UTC day (prompt + completion). 0 = no internal cap. */
  tpd: number;
  /**
   * Whether the provider counts limits per MODEL (Groq: each model has its
   * own RPM/TPM/RPD) or per ACCOUNT (OpenRouter's free-model allowance is
   * shared across every :free model).
   */
  scope: 'model' | 'account';
}

export interface ProviderConfig {
  name: ProviderName;
  enabled: boolean;
  /** Present-or-not only; the value never leaves this module except as a header. */
  apiKey: string;
  baseURL: string;
  models: Record<AiTask, string>;
  limits: ProviderLimits;
  timeoutMs: number;
  /** In-process cap on simultaneous calls to this provider. */
  concurrency: number;
  /**
   * The provider's FREE-plan account limits, as its rate-limit headers report
   * them. A response reporting HIGHER limits means the account is no longer on
   * the free plan — so the list price now applies — and the provider is
   * blocked as PAID_MODEL_BLOCKED. Unset = the provider has no such signal.
   */
  freePlan?: { maxRequestsPerDay: number; maxTokensPerMinute: number };
}

function providerModels(prefix: string): Record<AiTask, string> {
  const text = str(process.env[`${prefix}_MODEL_TEXT`], '');
  return {
    generation: text,
    fast: str(process.env[`${prefix}_MODEL_FAST`], text),
    vision: str(process.env[`${prefix}_MODEL_VISION`], ''),
  };
}

const requestTimeoutMs = int(process.env.AI_REQUEST_TIMEOUT_MS, 30_000);

export const aiConfig = {
  /** Only verified zero-cost routes. Forced true: see `paidAllowed()`. */
  freeOnly: true,
  /** Requested value, reported so an operator can see it was refused. */
  requestedFreeOnly: bool(process.env.AI_FREE_ONLY, true),
  requestedPaidFallback: bool(process.env.AI_ALLOW_PAID_FALLBACK, false),

  primary: str(process.env.AI_PRIMARY_PROVIDER, 'groq').toLowerCase() as ProviderName,
  secondary: str(process.env.AI_SECONDARY_PROVIDER, 'openrouter').toLowerCase() as ProviderName,

  /** Default per-request timeout; long generations get `longTimeoutMs`. */
  requestTimeoutMs,
  longTimeoutMs: int(process.env.AI_LONG_REQUEST_TIMEOUT_MS, 120_000),
  /** Retries of a TRANSIENT failure on the same route, before failover. */
  maxRetries: Math.max(0, int(process.env.AI_MAX_RETRIES, 2)),
  temperature: num(process.env.AI_TEMPERATURE, 0.2),
  maxTokens: int(process.env.AI_MAX_TOKENS, 4096),
  /** Bounded wait for rate-limit capacity before failing over / giving up. */
  capacityWaitMs: int(process.env.AI_CAPACITY_WAIT_MS, 15_000),

  breaker: {
    /** Consecutive transient failures that open a route's circuit. */
    threshold: int(process.env.AI_BREAKER_THRESHOLD, 5),
    cooldownMs: int(process.env.AI_BREAKER_COOLDOWN_MS, 60_000),
    /** A retired model / rejected key stays open this long before a probe. */
    permanentCooldownMs: int(process.env.AI_BREAKER_PERMANENT_COOLDOWN_MS, 15 * 60_000),
  },

  providers: {
    groq: {
      name: 'groq',
      enabled: bool(process.env.GROQ_ENABLED, true),
      apiKey: str(process.env.GROQ_API_KEY, ''),
      baseURL: str(process.env.GROQ_BASE_URL, 'https://api.groq.com/openai/v1'),
      models: providerModels('GROQ'),
      // Groq's published Free-plan limits (console.groq.com/docs/rate-limits,
      // read 2026-11-03), the same for gpt-oss-120b, gpt-oss-20b and
      // qwen3.8-27b, PER MODEL: 30 requests/min, 1,000 requests/day, 8,000
      // tokens/min, 200,000 tokens/day. This account's headers matched on
      // 2026-10-31 and 2026-11-03. Defaults sit BELOW them — a ceiling we
      // impose on ourselves; every response's headers tighten it live.
      limits: {
        rpm: int(process.env.GROQ_LIMIT_RPM, 25),
        tpm: int(process.env.GROQ_LIMIT_TPM, 6500),
        rpd: int(process.env.GROQ_LIMIT_RPD, 900),
        tpd: int(process.env.GROQ_LIMIT_TPD, 180_000),
        scope: 'model',
      },
      timeoutMs: int(process.env.GROQ_TIMEOUT_MS, requestTimeoutMs),
      concurrency: int(process.env.GROQ_CONCURRENCY, 4),
      // The Free plan is the only reason these models cost nothing: each has
      // a list price (catalog `pricing`) charged on the Developer plan, which
      // an account enters once a payment method is added. Developer limits
      // are far above these, so the headers reveal the change.
      freePlan: {
        maxRequestsPerDay: int(process.env.GROQ_FREE_PLAN_MAX_RPD, 1000),
        maxTokensPerMinute: int(process.env.GROQ_FREE_PLAN_MAX_TPM, 8000),
      },
    } as ProviderConfig,
    openrouter: {
      name: 'openrouter',
      enabled: bool(process.env.OPENROUTER_ENABLED, true),
      apiKey: str(process.env.OPENROUTER_API_KEY, ''),
      baseURL: str(process.env.OPENROUTER_BASE_URL, 'https://openrouter.ai/api/v1'),
      models: providerModels('OPENROUTER'),
      // OpenRouter's published free-model allowance for an account with no
      // purchased credits is 20 requests/min and 50/day, shared across all
      // :free models. This key reported is_free_tier=true on 2026-10-31.
      limits: {
        rpm: int(process.env.OPENROUTER_LIMIT_RPM, 15),
        tpm: int(process.env.OPENROUTER_LIMIT_TPM, 0),
        rpd: int(process.env.OPENROUTER_LIMIT_RPD, 45),
        tpd: int(process.env.OPENROUTER_LIMIT_TPD, 0),
        scope: 'account',
      },
      timeoutMs: int(process.env.OPENROUTER_TIMEOUT_MS, Math.max(requestTimeoutMs, 60_000)),
      concurrency: int(process.env.OPENROUTER_CONCURRENCY, 2),
    } as ProviderConfig,
    gemini: {
      name: 'gemini',
      // Off unless explicitly enabled — and even then see `geminiRoutable`.
      enabled: bool(process.env.GEMINI_ENABLED, false),
      apiKey: str(process.env.GEMINI_API_KEY, ''),
      baseURL: str(process.env.GEMINI_BASE_URL, 'https://generativelanguage.googleapis.com/v1beta/openai'),
      models: providerModels('GEMINI'),
      limits: {
        rpm: int(process.env.GEMINI_LIMIT_RPM, 8),
        tpm: int(process.env.GEMINI_LIMIT_TPM, 200_000),
        rpd: int(process.env.GEMINI_LIMIT_RPD, 200),
        tpd: int(process.env.GEMINI_LIMIT_TPD, 0),
        scope: 'model',
      },
      timeoutMs: int(process.env.GEMINI_TIMEOUT_MS, requestTimeoutMs),
      concurrency: int(process.env.GEMINI_CONCURRENCY, 2),
    } as ProviderConfig,
  } as Record<ProviderName, ProviderConfig>,

  gemini: {
    /**
     * The Gemini API Additional Terms prohibit use in services directed
     * towards or likely to be accessed by people under 18. Abhigyan Gurukul
     * serves school students, so production routing through Gemini needs a
     * documented authorization, not just GEMINI_ENABLED. Set this to true
     * ONLY once that exists in writing.
     */
    under18UseAuthorized: bool(process.env.GEMINI_UNDER18_USE_AUTHORIZED, false),
  },

  groq: {
    /**
     * Groq Zero Data Retention is an ORGANIZATION setting in the Groq console
     * (Settings → Data Controls, organization admins only); there is no API to
     * set or read it. Without it Groq may keep inputs/outputs up to 30 days
     * for reliability and abuse investigation. An operator who has switched
     * it on records that here; until then the health page and ai:verify say
     * so. It changes no routing — it records a fact the code cannot observe.
     */
    zeroDataRetentionConfirmed: bool(process.env.GROQ_ZDR_CONFIRMED, false),
  },

  /** PPT pipeline tuning. Model choice is a TASK; the router picks the model. */
  ppt: {
    planningModel: (str(process.env.PPT_PLANNING_MODEL, 'fast') === 'generation'
      ? 'generation'
      : 'fast') as 'fast' | 'generation',
    slideModel: (str(process.env.PPT_SLIDE_MODEL, 'generation') === 'fast'
      ? 'fast'
      : 'generation') as 'fast' | 'generation',
    redesignSlideModel: (str(process.env.PPT_REDESIGN_SLIDE_MODEL, 'fast') === 'generation'
      ? 'generation'
      : 'fast') as 'fast' | 'generation',
    /** Free-tier token budgets are small: keep slide fan-out modest. */
    slideConcurrency: int(process.env.PPT_SLIDE_CONCURRENCY, 2),
    reviewSlides: str(process.env.PPT_REVIEW_SLIDES, 'off').toLowerCase() === 'on',
    extractMaxBatches: int(process.env.PPT_EXTRACT_MAX_BATCHES, 6),
  },

  /**
   * For the generation task, try the same provider's FAST model before
   * leaving the provider. Groq limits each model separately, so this roughly
   * doubles free capacity under load (load test 2026-11-02); every generated
   * draft a student could see is teacher-reviewed. AI_GENERATION_FAST_FALLBACK=false
   * turns it off.
   */
  generationFastFallback: bool(process.env.AI_GENERATION_FAST_FALLBACK, true),

  /** Concurrency for runBatch fan-outs that do not name their own. */
  batchConcurrency: int(process.env.AI_BATCH_CONCURRENCY, 3),

  /**
   * Feature → provider tried FIRST (the other approved providers stay as
   * failover). Set from AI_FEATURE_PROVIDER_<FEATURE>, e.g.
   * AI_FEATURE_PROVIDER_TIMETABLE=openrouter.
   *
   * Timetable defaults to OpenRouter on measured evidence (2026-10-31, the
   * two-grid fixture, 34 populated cells): Groq qwen3.8-27b misread the date
   * and shifted cells one column; OpenRouter dots-3 returned all 34 cells and
   * the right date.
   */
  featureProviders: featureProviderMap({ timetable: 'openrouter' }),
};

function featureProviderMap(defaults: Record<string, ProviderName>): Record<string, ProviderName> {
  const out: Record<string, ProviderName> = { ...defaults };
  for (const [key, value] of Object.entries(process.env)) {
    const m = /^AI_FEATURE_PROVIDER_([A-Z_]+)$/.exec(key);
    const v = String(value || '').trim().toLowerCase() as ProviderName;
    if (m && PROVIDER_NAMES.includes(v)) out[m[1].toLowerCase()] = v;
  }
  return out;
}

/**
 * Paid inference is never allowed by this codebase. AI_ALLOW_PAID_FALLBACK=true
 * or AI_FREE_ONLY=false is reported as refused rather than honoured: turning
 * on spend must be a code change with review, not an env flip.
 */
export function paidAllowed(): false {
  return false;
}

/** Can Gemini serve production traffic? Both switches, by design. */
export function geminiRoutable(): boolean {
  return aiConfig.providers.gemini.enabled && aiConfig.gemini.under18UseAuthorized;
}

/**
 * Data-handling facts an operator must act on outside this codebase. Reported
 * (health page, ai:verify WARN rows); never blocks routing.
 */
export function complianceNotices(): string[] {
  const out: string[] = [];
  const groq = aiConfig.providers.groq;
  if (groq.enabled && groq.apiKey && !aiConfig.groq.zeroDataRetentionConfirmed) {
    out.push(
      'Groq Zero Data Retention is not confirmed. An organization admin must enable it at console.groq.com → Settings → Data Controls, then set GROQ_ZDR_CONFIRMED=true. Until then Groq may keep request logs for up to 30 days.',
    );
  }
  return out;
}

/** Configuration problems an operator should see (never includes secrets). */
export function configWarnings(): string[] {
  const out: string[] = [];
  if (!aiConfig.requestedFreeOnly) out.push('AI_FREE_ONLY=false was refused: only verified zero-cost models can be routed.');
  if (aiConfig.requestedPaidFallback) out.push('AI_ALLOW_PAID_FALLBACK=true was refused: paid fallback is disabled in code.');
  for (const name of [aiConfig.primary, aiConfig.secondary]) {
    if (!PROVIDER_NAMES.includes(name)) out.push(`Unknown AI provider "${name}" in AI_PRIMARY_PROVIDER/AI_SECONDARY_PROVIDER.`);
  }
  if (aiConfig.providers.gemini.enabled && !aiConfig.gemini.under18UseAuthorized) {
    out.push('GEMINI_ENABLED=true but GEMINI_UNDER18_USE_AUTHORIZED is not set: Gemini will not be routed (under-18 usage terms).');
  }
  for (const p of Object.values(aiConfig.providers)) {
    if (p.enabled && !p.apiKey) out.push(`${p.name} is enabled but its API key is not set.`);
  }
  return out;
}
