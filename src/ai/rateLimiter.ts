/**
 * Distributed rate limiting for provider quotas.
 *
 * ── Why shared, and shared by API key ───────────────────────────────────────
 * A provider's free allowance belongs to the API KEY, not to a server process.
 * Two backend instances (or a local dev server using the same key as
 * production) each counting on their own would together send twice the
 * allowance and collect 429s. So counters live in Redis and are keyed by a
 * fingerprint of the key — deliberately NOT by environment namespace.
 *
 * ── What is counted ─────────────────────────────────────────────────────────
 * Requests per minute, tokens per minute, requests per UTC day and tokens per
 * UTC day, in fixed windows, checked and reserved atomically (one Lua script). Token counts are
 * estimates at reservation and corrected with the provider's reported usage.
 *
 * The configured limits are ceilings we impose BELOW the provider's; the
 * provider's own headers (x-ratelimit-remaining-*, retry-after) then tighten
 * them live by opening a cooldown when the account runs dry.
 *
 * ── When Redis is unavailable ───────────────────────────────────────────────
 * The limiter falls back to in-process counters and logs once. That keeps AI
 * working through a Redis blip, at the cost of per-instance (not shared)
 * accounting until Redis returns.
 */
import { createHash } from 'crypto';
import { parseDelayMs } from './errors';
import type { ProviderConfig } from './config';

export interface LimitDecision {
  allowed: boolean;
  /** How long until a retry could succeed (ms). */
  retryAfterMs: number;
  reason?: 'rpm' | 'tpm' | 'rpd' | 'tpd' | 'cooldown';
}

type Limits = { rpm: number; tpm: number; rpd: number; tpd?: number };

export interface LimiterStore {
  acquire(scope: string, limits: Limits, tokens: number, now: number): Promise<LimitDecision>;
  adjustTokens(scope: string, delta: number, now: number): Promise<void>;
  cooldown(scope: string, ms: number): Promise<void>;
  usage(scope: string, now: number): Promise<{ minuteRequests: number; minuteTokens: number; dayRequests: number; dayTokens?: number; cooldownMs: number }>;
}

const minuteOf = (now: number) => Math.floor(now / 60_000);
const dayOf = (now: number) => Math.floor(now / 86_400_000);
const msToNextMinute = (now: number) => 60_000 - (now % 60_000);
const msToNextDay = (now: number) => 86_400_000 - (now % 86_400_000);

const keys = (scope: string, now: number) => ({
  rpm: `aiq:${scope}:m:${minuteOf(now)}:r`,
  tpm: `aiq:${scope}:m:${minuteOf(now)}:t`,
  rpd: `aiq:${scope}:d:${dayOf(now)}:r`,
  tpd: `aiq:${scope}:d:${dayOf(now)}:t`,
  cool: `aiq:${scope}:cool`,
});

// ── In-process store (fallback, and tests) ───────────────────────────────────

export function createMemoryStore(): LimiterStore {
  const counters = new Map<string, { value: number; expiresAt: number }>();
  const get = (k: string, now: number) => {
    const c = counters.get(k);
    if (!c || c.expiresAt <= now) return 0;
    return c.value;
  };
  const add = (k: string, by: number, ttl: number, now: number) => {
    const c = counters.get(k);
    if (!c || c.expiresAt <= now) counters.set(k, { value: by, expiresAt: now + ttl });
    else c.value += by;
  };
  return {
    async acquire(scope, limits, tokens, now) {
      const k = keys(scope, now);
      const cool = counters.get(k.cool);
      if (cool && cool.expiresAt > now) return { allowed: false, retryAfterMs: cool.expiresAt - now, reason: 'cooldown' };
      if (limits.rpd > 0 && get(k.rpd, now) + 1 > limits.rpd) return { allowed: false, retryAfterMs: msToNextDay(now), reason: 'rpd' };
      if (limits.rpm > 0 && get(k.rpm, now) + 1 > limits.rpm) return { allowed: false, retryAfterMs: msToNextMinute(now), reason: 'rpm' };
      const td = get(k.tpd, now);
      const tpd = limits.tpd || 0;
      if (tpd > 0 && td + tokens > tpd) return { allowed: false, retryAfterMs: msToNextDay(now), reason: 'tpd' };
      const t = get(k.tpm, now);
      if (limits.tpm > 0 && t > 0 && t + tokens > limits.tpm) return { allowed: false, retryAfterMs: msToNextMinute(now), reason: 'tpm' };
      add(k.rpm, 1, 61_000, now);
      add(k.tpm, tokens, 61_000, now);
      add(k.rpd, 1, 86_460_000, now);
      add(k.tpd, tokens, 86_460_000, now);
      return { allowed: true, retryAfterMs: 0 };
    },
    async adjustTokens(scope, delta, now) {
      if (!delta) return;
      add(keys(scope, now).tpm, delta, 61_000, now);
      add(keys(scope, now).tpd, delta, 86_460_000, now);
    },
    async cooldown(scope, ms) {
      const now = Date.now();
      const k = keys(scope, now).cool;
      const existing = counters.get(k);
      if (!existing || existing.expiresAt < now + ms) counters.set(k, { value: 1, expiresAt: now + ms });
    },
    async usage(scope, now) {
      const k = keys(scope, now);
      const cool = counters.get(k.cool);
      return {
        minuteRequests: get(k.rpm, now),
        minuteTokens: get(k.tpm, now),
        dayRequests: get(k.rpd, now),
        dayTokens: get(k.tpd, now),
        cooldownMs: cool && cool.expiresAt > now ? cool.expiresAt - now : 0,
      };
    },
  };
}

// ── Redis store ──────────────────────────────────────────────────────────────

const ACQUIRE_LUA = `
local cool = redis.call('PTTL', KEYS[4])
if cool > 0 then return {0, cool, 'cooldown'} end
local r = tonumber(redis.call('GET', KEYS[1]) or '0')
local t = tonumber(redis.call('GET', KEYS[2]) or '0')
local d = tonumber(redis.call('GET', KEYS[3]) or '0')
local td = tonumber(redis.call('GET', KEYS[5]) or '0')
local rpm = tonumber(ARGV[1])
local tpm = tonumber(ARGV[2])
local rpd = tonumber(ARGV[3])
local tok = tonumber(ARGV[4])
local tpd = tonumber(ARGV[7] or '0')
if rpd > 0 and d + 1 > rpd then return {0, tonumber(ARGV[6]), 'rpd'} end
if tpd > 0 and td + tok > tpd then return {0, tonumber(ARGV[6]), 'tpd'} end
if rpm > 0 and r + 1 > rpm then return {0, tonumber(ARGV[5]), 'rpm'} end
if tpm > 0 and t > 0 and t + tok > tpm then return {0, tonumber(ARGV[5]), 'tpm'} end
redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], 61000)
redis.call('INCRBY', KEYS[2], tok)
redis.call('PEXPIRE', KEYS[2], 61000)
redis.call('INCR', KEYS[3])
redis.call('PEXPIRE', KEYS[3], 86460000)
redis.call('INCRBY', KEYS[5], tok)
redis.call('PEXPIRE', KEYS[5], 86460000)
return {1, 0, ''}
`;

export function createRedisStore(client: any): LimiterStore {
  return {
    async acquire(scope, limits, tokens, now) {
      const k = keys(scope, now);
      const res = (await client.eval(
        ACQUIRE_LUA,
        5,
        k.rpm,
        k.tpm,
        k.rpd,
        k.cool,
        k.tpd,
        limits.rpm,
        limits.tpm,
        limits.rpd,
        tokens,
        msToNextMinute(now),
        msToNextDay(now),
        limits.tpd || 0,
      )) as [number, number, string];
      return {
        allowed: Number(res[0]) === 1,
        retryAfterMs: Number(res[1]) || 0,
        reason: (res[2] || undefined) as LimitDecision['reason'],
      };
    },
    async adjustTokens(scope, delta, now) {
      if (!delta) return;
      const k = keys(scope, now);
      await client
        .multi()
        .incrby(k.tpm, Math.round(delta))
        .pexpire(k.tpm, 61_000)
        .incrby(k.tpd, Math.round(delta))
        .pexpire(k.tpd, 86_460_000)
        .exec();
    },
    async cooldown(scope, ms) {
      const k = keys(scope, Date.now()).cool;
      const current = Number(await client.pttl(k));
      if (current < ms) await client.set(k, '1', 'PX', Math.max(1, Math.round(ms)));
    },
    async usage(scope, now) {
      const k = keys(scope, now);
      const [r, t, d, td, cool] = await Promise.all([client.get(k.rpm), client.get(k.tpm), client.get(k.rpd), client.get(k.tpd), client.pttl(k.cool)]);
      return {
        minuteRequests: Number(r || 0),
        minuteTokens: Number(t || 0),
        dayRequests: Number(d || 0),
        dayTokens: Number(td || 0),
        cooldownMs: Math.max(0, Number(cool) || 0),
      };
    },
  };
}

// ── The limiter ──────────────────────────────────────────────────────────────

let primaryStore: LimiterStore | null = null;
let primaryClient: any = null;
const fallbackStore = createMemoryStore();
let warnedFallback = false;

function store(): LimiterStore {
  if (primaryStore) return primaryStore;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const redis = require('../config/redis');
    if (redis.isRedisEnabled) {
      primaryClient = redis.redisClient;
      primaryStore = createRedisStore(primaryClient);
      return primaryStore;
    }
  } catch {
    /* no Redis in this process */
  }
  primaryStore = fallbackStore;
  return primaryStore;
}

async function withFallback<T>(fn: (s: LimiterStore) => Promise<T>): Promise<T> {
  const s = store();
  if (s === fallbackStore) return fn(s);
  // A disconnected client would hold every AI call for its command timeout
  // (5 s) before failing; while it reconnects, count locally instead.
  if (primaryClient && primaryClient.status !== undefined && primaryClient.status !== 'ready') {
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn(`[ai:limiter] Redis not connected (${primaryClient.status}); using per-process limits until it returns.`);
    }
    return fn(fallbackStore);
  }
  try {
    return await fn(s);
  } catch (err) {
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn(`[ai:limiter] Redis unavailable (${(err as Error)?.message}); using per-process limits until it returns.`);
    }
    return fn(fallbackStore);
  }
}

/** A short, non-reversible fingerprint of the provider key — never the key. */
export function keyFingerprint(cfg: ProviderConfig): string {
  return createHash('sha256').update(cfg.apiKey || 'none').digest('hex').slice(0, 10);
}

/** The quota scope a call counts against. Keyed by API-key fingerprint, never the key. */
export function limitScope(cfg: ProviderConfig, model: string): string {
  const fp = keyFingerprint(cfg);
  return cfg.limits.scope === 'model' ? `${cfg.name}:${fp}:${model}` : `${cfg.name}:${fp}`;
}

export const rateLimiter = {
  acquire(scope: string, cfg: ProviderConfig, tokens: number): Promise<LimitDecision> {
    return withFallback((s) => s.acquire(scope, cfg.limits, Math.max(1, Math.round(tokens)), Date.now()));
  },

  /** Correct the token estimate with what the provider actually counted. */
  reconcile(scope: string, estimated: number, actual: number): Promise<void> {
    if (!actual) return Promise.resolve();
    return withFallback((s) => s.adjustTokens(scope, actual - estimated, Date.now()));
  },

  cooldown(scope: string, ms: number): Promise<void> {
    return withFallback((s) => s.cooldown(scope, ms));
  },

  /**
   * Read the provider's own quota headers and open a cooldown when the
   * account is (nearly) out. Groq: x-ratelimit-remaining-requests is the
   * DAILY request budget, -tokens the per-minute token budget.
   */
  async observeHeaders(scope: string, headers: Record<string, string> | undefined): Promise<void> {
    if (!headers) return;
    const remReq = headers['x-ratelimit-remaining-requests'];
    const remTok = headers['x-ratelimit-remaining-tokens'];
    if (remReq !== undefined && Number(remReq) <= 0) {
      await this.cooldown(scope, parseDelayMs(headers['x-ratelimit-reset-requests']) ?? 60_000);
    } else if (remTok !== undefined && Number(remTok) < 300) {
      await this.cooldown(scope, parseDelayMs(headers['x-ratelimit-reset-tokens']) ?? 10_000);
    }
  },

  usage(scope: string) {
    return withFallback((s) => s.usage(scope, Date.now()));
  },

  /** Tests: inject a store (memory or a fake Redis). */
  useStore(s: LimiterStore | null): void {
    primaryStore = s;
    primaryClient = null;
    warnedFallback = false;
  },
};

/** Rough token estimate: ~4 chars/token for text, a fixed charge per image. */
export function estimateTokens(promptChars: number, maxTokens: number, images = 0): number {
  return Math.ceil(promptChars / 4) + images * 1000 + Math.min(maxTokens, 1500);
}
