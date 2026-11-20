/**
 * Per-route circuit breaker (route = provider + model), shared across backend
 * instances through Redis.
 *
 *   closed     calls pass; transient failures are counted
 *   open       calls skip this route (the router fails over) until the
 *              cooldown ends
 *   half-open  one trial call — ONE across every instance; success closes,
 *              failure re-opens
 *
 * A permanent failure (retired model, rejected key, paid route) opens the
 * circuit at once for the long cooldown: there is no point sending the next
 * hundred requests to learn the same thing.
 *
 * ── Why shared ──────────────────────────────────────────────────────────────
 * With several instances (cluster forks, a separate worker process, a second
 * Railway replica) each one used to learn a dead route on its own, so a
 * retired model was asked once per instance per cooldown, and the half-open
 * probe ran N times at once. The state now lives in Redis, keyed like the
 * quota counters — by provider, API-key FINGERPRINT and model — because a
 * route's health belongs to the key: a developer's rejected key must never
 * open production's circuit, and the two share one Redis.
 *
 * ── When Redis is not there ─────────────────────────────────────────────────
 * The breaker is on the one path that must keep working when Redis does not.
 * If the Redis client is not `ready`, or a command fails, the decision is made
 * from this process's own state at once (no command timeout is waited out),
 * and the shared state is used again as soon as Redis answers. Every outcome
 * is also mirrored locally, so the fallback starts from what this instance
 * last knew rather than from "closed".
 */
import { aiConfig } from './config';
import type { AiError } from './errors';

export type BreakerState = 'closed' | 'open' | 'half-open';
type Effect = 'none' | 'transient' | 'permanent';

export interface BreakerRecord {
  state: BreakerState;
  failures: number;
  openedUntil: number;
  lastCode?: string;
}

export interface BreakerPolicy {
  threshold: number;
  cooldownMs: number;
  permanentCooldownMs: number;
  /** How long a half-open trial may hold the probe before another instance may try. */
  trialTtlMs: number;
}

/** Storage for breaker records. Every method is atomic for one key. */
export interface BreakerStore {
  /** May a call pass now? Claims the half-open trial when the cooldown is over. */
  admit(key: string, now: number, policy: BreakerPolicy): Promise<{ pass: boolean; record: BreakerRecord }>;
  success(key: string): Promise<BreakerRecord>;
  failure(key: string, effect: Effect, code: string, now: number, policy: BreakerPolicy): Promise<BreakerRecord>;
  read(key: string): Promise<BreakerRecord>;
}

const CLOSED = (): BreakerRecord => ({ state: 'closed', failures: 0, openedUntil: 0 });

// ── In-process store (fallback, single instance, tests) ─────────────────────

export function createMemoryBreakerStore(): BreakerStore & { clear(): void; set(key: string, record: BreakerRecord): void } {
  const records = new Map<string, BreakerRecord & { trialUntil: number }>();
  const get = (key: string) => {
    let r = records.get(key);
    if (!r) {
      r = { ...CLOSED(), trialUntil: 0 };
      records.set(key, r);
    }
    return r;
  };
  const view = (r: BreakerRecord): BreakerRecord => ({ state: r.state, failures: r.failures, openedUntil: r.openedUntil, lastCode: r.lastCode });
  return {
    async admit(key, now, policy) {
      const r = get(key);
      if (r.state === 'closed') return { pass: true, record: view(r) };
      if (r.state === 'open' && now < r.openedUntil) return { pass: false, record: view(r) };
      if (r.trialUntil > now) return { pass: false, record: view(r) };
      r.state = 'half-open';
      r.trialUntil = now + policy.trialTtlMs;
      return { pass: true, record: view(r) };
    },
    async success(key) {
      const r = get(key);
      r.state = 'closed';
      r.failures = 0;
      r.trialUntil = 0;
      return view(r);
    },
    async failure(key, effect, code, now, policy) {
      const r = get(key);
      r.trialUntil = 0;
      r.lastCode = code;
      if (effect === 'none') {
        if (r.state === 'half-open') r.state = 'closed';
      } else if (effect === 'permanent') {
        r.state = 'open';
        r.openedUntil = now + policy.permanentCooldownMs;
      } else {
        r.failures += 1;
        if (r.state === 'half-open' || r.failures >= policy.threshold) {
          r.state = 'open';
          r.openedUntil = now + policy.cooldownMs;
        }
      }
      return view(r);
    },
    async read(key) {
      return view(get(key));
    },
    /** Adopt a record decided elsewhere (the shared store). No trial is held locally. */
    set(key, record) {
      records.set(key, { ...record, trialUntil: 0 });
    },
    clear() {
      records.clear();
    },
  };
}

// ── Redis store ──────────────────────────────────────────────────────────────

// KEYS[1] record hash, KEYS[2] trial lock. ARGV: now, trialTtlMs.
const ADMIT_LUA = `
local st = redis.call('HGET', KEYS[1], 'state') or 'closed'
local f = redis.call('HGET', KEYS[1], 'failures') or '0'
local ou = tonumber(redis.call('HGET', KEYS[1], 'openedUntil') or '0')
local lc = redis.call('HGET', KEYS[1], 'lastCode') or ''
local now = tonumber(ARGV[1])
if st == 'closed' then return {1, st, f, tostring(ou), lc} end
if st == 'open' and now < ou then return {0, st, f, tostring(ou), lc} end
if redis.call('SET', KEYS[2], '1', 'NX', 'PX', tonumber(ARGV[2])) then
  redis.call('HSET', KEYS[1], 'state', 'half-open')
  redis.call('PEXPIRE', KEYS[1], 86400000)
  return {1, 'half-open', f, tostring(ou), lc}
end
return {0, st, f, tostring(ou), lc}
`;

// KEYS[1] record hash, KEYS[2] trial lock. ARGV: effect, code, now, threshold, cooldownMs, permanentMs.
const FAILURE_LUA = `
local st = redis.call('HGET', KEYS[1], 'state') or 'closed'
local f = tonumber(redis.call('HGET', KEYS[1], 'failures') or '0')
local ou = tonumber(redis.call('HGET', KEYS[1], 'openedUntil') or '0')
local now = tonumber(ARGV[3])
redis.call('DEL', KEYS[2])
if ARGV[1] == 'none' then
  if st == 'half-open' then st = 'closed' end
elseif ARGV[1] == 'permanent' then
  st = 'open'
  ou = now + tonumber(ARGV[6])
else
  f = f + 1
  if st == 'half-open' or f >= tonumber(ARGV[4]) then
    st = 'open'
    ou = now + tonumber(ARGV[5])
  end
end
redis.call('HSET', KEYS[1], 'state', st, 'failures', f, 'openedUntil', ou, 'lastCode', ARGV[2])
redis.call('PEXPIRE', KEYS[1], 86400000)
return {st, tostring(f), tostring(ou), ARGV[2]}
`;

export function createRedisBreakerStore(client: any): BreakerStore {
  const k = (key: string) => ({ rec: `aicb:${key}`, trial: `aicb:${key}:trial` });
  const toRecord = (state: string, failures: unknown, openedUntil: unknown, lastCode: unknown): BreakerRecord => ({
    state: (state || 'closed') as BreakerState,
    failures: Number(failures) || 0,
    openedUntil: Number(openedUntil) || 0,
    lastCode: lastCode ? String(lastCode) : undefined,
  });
  return {
    async admit(key, now, policy) {
      const { rec, trial } = k(key);
      const r = (await client.eval(ADMIT_LUA, 2, rec, trial, now, policy.trialTtlMs)) as [number, string, string, string, string];
      return { pass: Number(r[0]) === 1, record: toRecord(r[1], r[2], r[3], r[4]) };
    },
    async success(key) {
      const { rec, trial } = k(key);
      await client.multi().hset(rec, 'state', 'closed', 'failures', 0, 'openedUntil', 0).pexpire(rec, 86_400_000).del(trial).exec();
      return CLOSED();
    },
    async failure(key, effect, code, now, policy) {
      const { rec, trial } = k(key);
      const r = (await client.eval(
        FAILURE_LUA,
        2,
        rec,
        trial,
        effect,
        code,
        now,
        policy.threshold,
        policy.cooldownMs,
        policy.permanentCooldownMs,
      )) as [string, string, string, string];
      return toRecord(r[0], r[1], r[2], r[3]);
    },
    async read(key) {
      const h = (await client.hgetall(k(key).rec)) as Record<string, string>;
      return h && h.state ? toRecord(h.state, h.failures, h.openedUntil, h.lastCode) : CLOSED();
    },
  };
}

// ── The breaker ──────────────────────────────────────────────────────────────

const policy = (): BreakerPolicy => ({
  threshold: aiConfig.breaker.threshold,
  cooldownMs: aiConfig.breaker.cooldownMs,
  permanentCooldownMs: aiConfig.breaker.permanentCooldownMs,
  // Longest a single provider call may take, plus a margin.
  trialTtlMs: Math.max(aiConfig.longTimeoutMs, aiConfig.requestTimeoutMs) + 15_000,
});

const local = createMemoryBreakerStore();
/** Last known state per route key (shared or local), for snapshots and alerts. */
const mirror = new Map<string, BreakerRecord & { shared: boolean }>();
const listeners: Array<(key: string, state: BreakerState, code?: string) => void> = [];
let sharedStore: BreakerStore | null | undefined; // undefined = not resolved yet
let sharedClient: any = null;
let warned = false;

/** The Redis store when the client is connected; null otherwise (decide locally). */
function shared(): BreakerStore | null {
  if (sharedStore === undefined) {
    sharedStore = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const redis = require('../config/redis');
      if (redis.isRedisEnabled) {
        sharedClient = redis.redisClient;
        sharedStore = createRedisBreakerStore(sharedClient);
      }
    } catch {
      /* no Redis in this process */
    }
  }
  if (!sharedStore) return null;
  // Not connected → do not wait out a command timeout on every AI call.
  if (sharedClient && sharedClient.status !== undefined && sharedClient.status !== 'ready') return null;
  return sharedStore;
}

function noteFallback(err: unknown): void {
  if (warned) return;
  warned = true;
  console.warn(`[ai:breaker] Redis unavailable (${(err as Error)?.message}); circuit state is per-process until it returns.`);
}

function remember(key: string, record: BreakerRecord, isShared: boolean): void {
  const before = mirror.get(key)?.state ?? 'closed';
  mirror.set(key, { ...record, shared: isShared });
  if (before !== record.state) for (const l of listeners) l(key, record.state, record.lastCode);
}

async function run<T extends { record?: BreakerRecord } | BreakerRecord>(
  key: string,
  sharedKey: string | undefined,
  op: (s: BreakerStore, k: string) => Promise<T>,
): Promise<T> {
  const s = sharedKey ? shared() : null;
  if (s && sharedKey) {
    try {
      const out = await op(s, sharedKey);
      const record = 'record' in out && out.record ? out.record : (out as BreakerRecord);
      // Keep the local store in step, so a Redis outage starts from the last
      // shared state instead of "closed".
      local.set(key, record);
      remember(key, record, true);
      warned = false;
      return out;
    } catch (err) {
      noteFallback(err);
    }
  }
  const out = await op(local, key);
  remember(key, 'record' in out && out.record ? out.record : (out as BreakerRecord), false);
  return out;
}

export const breaker = {
  /**
   * May a call use this route right now? Claims the half-open trial if so.
   * `sharedKey` (provider:keyFingerprint:model) makes the decision shared
   * through Redis; without it the state is this process's alone.
   */
  async canPass(key: string, sharedKey?: string, now = Date.now()): Promise<boolean> {
    const { pass } = await run(key, sharedKey, (s, k) => s.admit(k, now, policy()));
    return pass;
  },

  async success(key: string, sharedKey?: string): Promise<void> {
    await run(key, sharedKey, (s, k) => s.success(k));
  },

  async failure(key: string, err: AiError, sharedKey?: string, now = Date.now()): Promise<void> {
    await run(key, sharedKey, (s, k) => s.failure(k, err.breakerEffect, err.code, now, policy()));
  },

  /** Last known state (this process's view of the shared state). */
  state(key: string): BreakerRecord {
    const m = mirror.get(key);
    return m ? { state: m.state, failures: m.failures, openedUntil: m.openedUntil, lastCode: m.lastCode } : CLOSED();
  },

  snapshot(): Record<string, BreakerRecord & { shared: boolean }> {
    const out: Record<string, BreakerRecord & { shared: boolean }> = {};
    for (const [k, e] of mirror) out[k] = { ...e };
    return out;
  },

  onTransition(fn: (key: string, state: BreakerState, code?: string) => void): void {
    listeners.push(fn);
  },

  /** Tests: use this store as the shared one (null = local only, undefined = resolve Redis again). */
  useSharedStore(store: BreakerStore | null | undefined): void {
    sharedStore = store;
    sharedClient = null;
  },

  /** Tests only. */
  reset(): void {
    local.clear();
    mirror.clear();
  },
};
