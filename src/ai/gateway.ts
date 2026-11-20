/**
 * The AI gateway — the single seam every feature calls.
 *
 *   ai.chat / ai.text / ai.chatJSON / ai.vision / ai.visionText / ai.health
 *
 * Feature code names a TASK (generation | fast | vision) and gets an answer.
 * Here, for each call:
 *
 *   1. ROUTES   primary then secondary provider, keeping only routes that are
 *               enabled, keyed, allowlisted as zero-cost, capable of what the
 *               call needs (image? JSON?), and (Gemini) legally routable.
 *   2. BREAKER  a route whose circuit is open is skipped (state shared
 *               across instances through Redis, per API key).
 *   3. LIMITS   a shared (Redis) per-key quota is reserved before sending; a
 *               full quota waits briefly or fails over, never overspends.
 *   4. SEND     with the route's timeout; transient failures retry with
 *               bounded backoff, permanent ones never retry.
 *   5. FAILOVER provider-scoped failures move to the next route.
 *   6. RECORD   metrics, alerts, rate-limit headers, and the token ledger.
 *
 * Errors leave as AiError with a normalized code and a user-safe message.
 */
import { aiConfig, geminiRoutable, PROVIDER_NAMES, type AiTask, type ProviderConfig, type ProviderName } from './config';
import { findModel, MODEL_REGISTRY, type ModelEntry } from './modelRegistry';
import { AiError, toAiError } from './errors';
import { breaker } from './circuitBreaker';
import { monitor, raiseAlert } from './monitor';
import { estimateTokens, keyFingerprint, limitScope, rateLimiter } from './rateLimiter';
import { logAICall } from './logging';
import { safeParse } from './json';
import { currentAiContext } from './context';
import { OpenAiCompatibleProvider } from './providers/openAiCompatible';
import type { AIProvider, AIResponse, ChatMessage, ChatOptions, ChatResult, HealthResult, VisionImage } from './types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Providers ────────────────────────────────────────────────────────────────

const adapters = new Map<ProviderName, AIProvider>();
let fetchOverride: typeof fetch | undefined;

export function getAdapter(name: ProviderName): AIProvider {
  let a = adapters.get(name);
  if (!a) {
    a = new OpenAiCompatibleProvider(aiConfig.providers[name], fetchOverride || fetch);
    adapters.set(name, a);
  }
  return a;
}

/** Tests: route every provider through a fake fetch. */
export function setProviderFetch(impl: typeof fetch | undefined): void {
  fetchOverride = impl;
  adapters.clear();
}

// In-process concurrency per provider (the shared limiter governs quotas).
const inFlight = new Map<ProviderName, number>();
const waiters = new Map<ProviderName, Array<() => void>>();
async function acquireSlot(cfg: ProviderConfig): Promise<() => void> {
  const max = Math.max(1, cfg.concurrency);
  while ((inFlight.get(cfg.name) || 0) >= max) {
    await new Promise<void>((resolve) => {
      const q = waiters.get(cfg.name) || [];
      q.push(resolve);
      waiters.set(cfg.name, q);
    });
  }
  inFlight.set(cfg.name, (inFlight.get(cfg.name) || 0) + 1);
  return () => {
    inFlight.set(cfg.name, Math.max(0, (inFlight.get(cfg.name) || 1) - 1));
    const next = waiters.get(cfg.name)?.shift();
    if (next) next();
  };
}

// ── Routing ──────────────────────────────────────────────────────────────────

export interface Route {
  cfg: ProviderConfig;
  entry: ModelEntry;
  /** provider:model — logs, metrics, health. */
  key: string;
  /** provider:keyFingerprint:model — the circuit state shared through Redis. */
  breakerKey: string;
}

const TASK_TOKEN = /^task:(generation|fast|vision)$/;

function taskOf(opts: ChatOptions, needsVision: boolean): AiTask {
  if (opts.task) return opts.task;
  const m = opts.model && TASK_TOKEN.exec(opts.model);
  if (m) return m[1] as AiTask;
  return needsVision ? 'vision' : 'generation';
}

/** Ordered, approved routes for a call — and why the others were dropped. */
export function resolveRoutes(
  task: AiTask,
  needs: { vision: boolean; json: boolean },
  explicitModel?: string,
  feature?: string,
): { routes: Route[]; skipped: string[] } {
  const routes: Route[] = [];
  const skipped: string[] = [];
  // A feature with a measured better provider tries it first; the configured
  // primary/secondary remain behind it as failover. Never adds a provider
  // that is not already primary or secondary.
  const preferred = feature ? aiConfig.featureProviders[feature] : undefined;
  const base = [aiConfig.primary, aiConfig.secondary];
  const order = [...new Set(preferred && base.includes(preferred) ? [preferred, ...base] : base)].filter((n) =>
    PROVIDER_NAMES.includes(n),
  );
  for (const name of order) {
    const cfg = aiConfig.providers[name];
    if (!cfg.enabled) { skipped.push(`${name}: disabled`); continue; }
    if (!cfg.apiKey) { skipped.push(`${name}: no API key`); continue; }
    if (name === 'gemini' && !geminiRoutable()) { skipped.push('gemini: not authorized for under-18 users'); continue; }
    const raw = explicitModel && !TASK_TOKEN.test(explicitModel) ? explicitModel : undefined;
    let modelId = raw && findModel(name, raw) ? raw : cfg.models[task];
    if (!modelId && task === 'fast') modelId = cfg.models.generation;
    if (!modelId) { skipped.push(`${name}: no ${task} model configured`); continue; }
    const entry = findModel(name, modelId);
    if (!entry) { skipped.push(`${name}: "${modelId}" is not in the zero-cost allowlist`); continue; }
    if (needs.vision && !entry.capabilities.vision) { skipped.push(`${name}: ${modelId} cannot read images`); continue; }
    if (needs.json && !entry.capabilities.json) { skipped.push(`${name}: ${modelId} has no JSON mode`); continue; }
    const fp = keyFingerprint(cfg);
    routes.push({ cfg, entry, key: `${name}:${modelId}`, breakerKey: `${name}:${fp}:${modelId}` });
    // Capacity fallback inside the provider (separate per-model quota).
    if (task === 'generation' && aiConfig.generationFastFallback && !raw) {
      const fastId = cfg.models.fast;
      const fast = fastId && fastId !== modelId ? findModel(name, fastId) : undefined;
      if (fast && fast.tasks.includes('generation') && (!needs.vision || fast.capabilities.vision) && (!needs.json || fast.capabilities.json)) {
        routes.push({ cfg, entry: fast, key: `${name}:${fastId}`, breakerKey: `${name}:${fp}:${fastId}` });
      }
    }
  }
  return { routes, skipped };
}

/**
 * Environment for a child process that cannot call the gateway in-process
 * (the EPUB automation runner). It receives ONE approved route — never the
 * other providers' keys — resolved through the same allowlist, with the same
 * provider policy body. Returns null when no route is approved.
 */
export function runnerRouteEnv(task: AiTask = 'fast'): Record<string, string> | null {
  const { routes } = resolveRoutes(task, { vision: false, json: true });
  const r = routes[0];
  if (!r) return null;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { providerPolicyBody } = require('./providers/openAiCompatible');
  return {
    AI_RUNNER_BASE_URL: r.cfg.baseURL,
    AI_RUNNER_MODEL: r.entry.id,
    AI_RUNNER_API_KEY: r.cfg.apiKey,
    AI_RUNNER_EXTRA_BODY: JSON.stringify({ ...(r.entry.requestExtras || {}), ...providerPolicyBody(r.cfg.name, true) }),
    AI_RUNNER_MAX_TOKENS: String(Math.min(3072, r.cfg.limits.tpm ? Math.floor(r.cfg.limits.tpm * 0.5) : 3072)),
  };
}

/**
 * Env var names that hold provider credentials or routing — never inherited by
 * children. Matches the GOOGLE_APPLICATION_CREDENTIALS PREFIX: the deployment
 * also carries GOOGLE_APPLICATION_CREDENTIALS_BASE64 (a whole service-account
 * key), which the exact match used to let through to the automation runner.
 */
export const PROVIDER_SECRET_ENV = /^(GROQ|OPENROUTER|GEMINI|NVIDIA|OLLAMA)_|^GOOGLE_APPLICATION_CREDENTIALS/;

// ── Images ───────────────────────────────────────────────────────────────────

const MAX_IMAGE_BYTES = 3_500_000; // under the providers' 4 MB base64 ceiling
const MAX_IMAGE_EDGE = 2048;
const MAX_IMAGES = 5;

/**
 * Normalize to JPEG/PNG, cap the longest edge, re-encode if still too big.
 * Data minimization as well as compatibility: EXIF (location, device) is
 * dropped by the re-encode.
 */
export async function prepareImages(images: VisionImage[]): Promise<VisionImage[]> {
  if (images.length > MAX_IMAGES) {
    throw new AiError('INVALID_REQUEST', { message: `At most ${MAX_IMAGES} images can be read in one request.` });
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sharp = require('sharp');
  const out: VisionImage[] = [];
  for (const img of images) {
    const buf = Buffer.isBuffer(img.data) ? img.data : Buffer.from(String(img.data), 'base64');
    let pipeline;
    try {
      pipeline = sharp(buf, { failOn: 'error' }).rotate();
      const meta = await sharp(buf).metadata();
      if (!meta.format) throw new Error('not an image');
      const resized = pipeline.resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: 'inside', withoutEnlargement: true });
      let data: Buffer = meta.hasAlpha ? await resized.png().toBuffer() : await resized.jpeg({ quality: 88 }).toBuffer();
      let mimeType = meta.hasAlpha ? 'image/png' : 'image/jpeg';
      if (data.length > MAX_IMAGE_BYTES) {
        data = await sharp(data).resize({ width: 1600, height: 1600, fit: 'inside' }).jpeg({ quality: 75 }).toBuffer();
        mimeType = 'image/jpeg';
      }
      const size = await sharp(data).metadata();
      out.push({ data, mimeType, width: size.width, height: size.height });
    } catch (err) {
      throw new AiError('INVALID_REQUEST', { message: 'The image could not be read. Please upload a JPEG, PNG or WebP image.', detail: (err as Error)?.message });
    }
  }
  return out;
}

// ── Execution ────────────────────────────────────────────────────────────────

type Payload =
  | { kind: 'text' | 'json'; messages: ChatMessage[] }
  | { kind: 'vision'; prompt: string; images: VisionImage[]; system?: string; json: boolean };

/**
 * Prompt tokens an image costs. Vision models tile the image: Qwen-VL (Groq's
 * vision model) spends one token per 28×28-pixel patch, so a 2048-pixel
 * timetable is ~2,800 tokens, not the flat 1,000 assumed before. That under-
 * estimate let max_tokens fill the rest of Groq's 8,000-token Free-plan
 * window and Groq refused every timetable as "request too large" (live,
 * 2026-11-17). Unknown size → the old flat estimate.
 */
export function imageTokens(images: VisionImage[]): number {
  return images.reduce(
    (n, img) => n + (img.width && img.height ? Math.ceil(img.width / 28) * Math.ceil(img.height / 28) + 16 : 1000),
    0,
  );
}

function promptChars(p: Payload): number {
  if (p.kind === 'vision') return p.prompt.length + (p.system?.length || 0);
  return p.messages.reduce((n, m) => n + m.content.length, 0);
}

/**
 * Keep a request inside the route's per-minute token budget. Groq answers
 * 413 to any single request whose prompt + max_tokens exceed the minute's
 * allowance, so asking for 16k tokens on an 8k/min account fails outright.
 */
function clampMaxTokens(route: Route, requested: number, promptTokens: number): number {
  const tpm = route.cfg.limits.tpm;
  if (!tpm) return requested;
  const room = Math.floor(tpm * 0.95) - promptTokens;
  return Math.max(256, Math.min(requested, room));
}

async function execute(payload: Payload, opts: ChatOptions): Promise<ChatResult> {
  const needsVision = payload.kind === 'vision';
  const needsJson = payload.kind === 'json' || (payload.kind === 'vision' && payload.json);
  const task = taskOf(opts, needsVision);
  const ctx = currentAiContext();
  const feature = opts.feature || ctx.feature;
  const { routes, skipped } = resolveRoutes(task, { vision: needsVision, json: needsJson }, opts.model, feature);

  if (!routes.length) {
    const err = new AiError(needsVision ? 'UNSUPPORTED_CAPABILITY' : 'PROVIDER_UNAVAILABLE', {
      detail: `no approved route for task=${task} (${skipped.join('; ') || 'no providers configured'})`,
    });
    logAICall({ provider: '-', model: '-', label: opts.label, task, feature, latencyMs: 0, ok: false, errorCode: err.code, error: err.detail });
    throw err;
  }

  const deadline = opts.maxDurationMs ? Date.now() + opts.maxDurationMs : undefined;
  const remaining = () => (deadline ? deadline - Date.now() : Infinity);
  const requestedMax = opts.maxTokens ?? aiConfig.maxTokens;
  let lastErr: AiError | undefined;
  // Every route that was out of CAPACITY, and when each said it would be back.
  const capacityWaits: number[] = [];
  // Routes skipped unasked because their circuit was open after an OUTAGE.
  const circuitWaits: number[] = [];
  let attempted = false;
  const OUTAGE_CODES = new Set(['PROVIDER_UNAVAILABLE', 'TIMEOUT']);
  let anyRateLimited = false;
  const noteCapacity = (e: AiError) => {
    if (e.code !== 'RATE_LIMITED' && e.code !== 'QUOTA_EXHAUSTED') return;
    capacityWaits.push(e.retryAfterMs ?? (e.code === 'QUOTA_EXHAUSTED' ? 3_600_000 : 60_000));
    if (e.code === 'RATE_LIMITED') anyRateLimited = true;
  };

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    if (remaining() <= 0) break;
    if (!(await breaker.canPass(route.key, route.breakerKey))) {
      const st = breaker.state(route.key);
      if (!st.lastCode || OUTAGE_CODES.has(st.lastCode)) circuitWaits.push(Math.max(1_000, st.openedUntil - Date.now()));
      lastErr = new AiError('PROVIDER_UNAVAILABLE', { provider: route.cfg.name, model: route.entry.id, detail: 'circuit open' });
      continue;
    }
    attempted = true;
    const scope = limitScope(route.cfg, route.entry.id);
    const imgTokens = payload.kind === 'vision' ? imageTokens(payload.images) : 0;
    const promptTokens = Math.ceil(promptChars(payload) / 4) + imgTokens;
    const maxTokens = clampMaxTokens(route, requestedMax, promptTokens);
    const estimate = estimateTokens(promptChars(payload), maxTokens, 0) + imgTokens;
    const timeoutMs = Math.min(
      remaining(),
      requestedMax > 4096 ? Math.max(route.cfg.timeoutMs, aiConfig.longTimeoutMs) : route.cfg.timeoutMs,
    );

    for (let attempt = 0; attempt <= aiConfig.maxRetries; attempt++) {
      // Reserve quota, waiting briefly for the next window if that is close.
      let decision = await rateLimiter.acquire(scope, route.cfg, estimate);
      const waitBudget = Math.min(aiConfig.capacityWaitMs, remaining());
      const waitStarted = Date.now();
      const daily = (r?: string) => r === 'rpd' || r === 'tpd';
      while (!decision.allowed && !daily(decision.reason) && decision.retryAfterMs <= waitBudget - (Date.now() - waitStarted)) {
        await sleep(Math.min(decision.retryAfterMs + 50, 5_000));
        decision = await rateLimiter.acquire(scope, route.cfg, estimate);
      }
      if (!decision.allowed) {
        lastErr = new AiError(daily(decision.reason) ? 'QUOTA_EXHAUSTED' : 'RATE_LIMITED', {
          provider: route.cfg.name,
          model: route.entry.id,
          retryAfterMs: decision.retryAfterMs,
          detail: `internal ${decision.reason} limit`,
        });
        noteCapacity(lastErr);
        break; // fail over; never overspend this route
      }

      const release = await acquireSlot(route.cfg);
      const started = Date.now();
      let res: AIResponse | undefined;
      let err: AiError | undefined;
      try {
        const adapter = getAdapter(route.cfg.name);
        const base = {
          model: route.entry.id,
          temperature: opts.temperature,
          topP: opts.topP,
          maxTokens,
          reasoning: opts.reasoning,
          timeoutMs: Math.max(1_000, timeoutMs),
        };
        res =
          payload.kind === 'vision'
            ? await adapter.analyzeImage({ ...base, prompt: payload.prompt, images: payload.images, system: payload.system, json: payload.json })
            : payload.kind === 'json'
              ? await adapter.generateJSON({ ...base, messages: payload.messages })
              : await adapter.generateText({ ...base, messages: payload.messages });
      } catch (e) {
        err = toAiError(e, { provider: route.cfg.name, model: route.entry.id });
      } finally {
        release();
      }

      const headers = res?.rateLimitHeaders || (err as any)?.rateLimitHeaders;
      monitor.rateLimit(route.key, headers || {});
      rateLimiter.observeHeaders(scope, headers).catch(() => undefined);

      if (res) {
        rateLimiter.reconcile(scope, estimate, res.usage.totalTokens).catch(() => undefined);
        await breaker.success(route.key, route.breakerKey);
        monitor.ok(route.key, res.latencyMs, res.usage.totalTokens);
        logAICall({
          provider: res.provider, model: res.model, label: opts.label, task, feature, latencyMs: res.latencyMs,
          usage: res.usage, retries: attempt, ok: true, fellBack: i > 0, costUsd: res.costUsd,
        });
        const { rateLimitHeaders: _h, ...result } = res;
        return { ...result, failover: i > 0 };
      }

      lastErr = err!;
      noteCapacity(lastErr);
      await breaker.failure(route.key, lastErr, route.breakerKey);
      if (lastErr.code === 'PAID_MODEL_BLOCKED' && /paid plan/.test(lastErr.detail || '')) {
        // The PLAN is the account's, not the model's: every model behind this
        // key is billed now, so close them all instead of letting each one
        // reveal it with a billed call of its own.
        const fp = keyFingerprint(route.cfg);
        for (const m of MODEL_REGISTRY.filter((x) => x.provider === route.cfg.name && x.id !== route.entry.id)) {
          await breaker.failure(`${m.provider}:${m.id}`, lastErr, `${m.provider}:${fp}:${m.id}`);
        }
      }
      monitor.error(route.key, lastErr);
      logAICall({
        provider: route.cfg.name, model: route.entry.id, label: opts.label, task, feature,
        latencyMs: Date.now() - started, retries: attempt, ok: false, errorCode: lastErr.code, error: lastErr.detail,
      });
      if (lastErr.code === 'RATE_LIMITED' || lastErr.code === 'QUOTA_EXHAUSTED') {
        const cool = lastErr.retryAfterMs ?? (lastErr.code === 'QUOTA_EXHAUSTED' ? 60 * 60_000 : 20_000);
        rateLimiter.cooldown(scope, cool).catch(() => undefined);
        if (lastErr.code === 'RATE_LIMITED' && (lastErr.retryAfterMs ?? 0) > 5_000) break; // long wait: fail over instead
      }
      if (!lastErr.retryable || attempt === aiConfig.maxRetries) break;
      const backoff = Math.min(500 * 2 ** attempt + Math.floor(Math.random() * 250), Math.max(0, remaining() - 1_000));
      if (backoff <= 0) break;
      await sleep(lastErr.retryAfterMs && lastErr.retryAfterMs <= 5_000 ? lastErr.retryAfterMs : backoff);
    }

    if (lastErr && !lastErr.failover) break; // the request is the problem, not the route
    if (i < routes.length - 1) monitor.failover(route.key);
  }

  let err = lastErr || new AiError('PROVIDER_UNAVAILABLE', { detail: 'no route answered' });
  // Nothing was sent: every route is circuit-open after an outage. Say when
  // the first may be probed, so queued work waits instead of failing.
  if (!attempted && circuitWaits.length === routes.length) {
    err = new AiError('PROVIDER_UNAVAILABLE', {
      retryAfterMs: Math.min(...circuitWaits) + 250,
      circuitOpen: true,
      detail: `every route is circuit-open (${routes.length})`,
    });
  }
  // Out of capacity everywhere: report the EARLIEST any route comes back,
  // not the last route's wait. One provider's exhausted DAILY allowance must
  // not park a job until tomorrow when another frees up within the minute
  // (load test 2026-11-02).
  if (capacityWaits.length && (err.code === 'RATE_LIMITED' || err.code === 'QUOTA_EXHAUSTED')) {
    err = new AiError(anyRateLimited ? 'RATE_LIMITED' : 'QUOTA_EXHAUSTED', {
      provider: err.provider,
      model: err.model,
      retryAfterMs: Math.min(...capacityWaits),
      detail: `all routes out of capacity (${capacityWaits.length})`,
    });
  }
  if (routes.every((r) => breaker.state(r.key).state === 'open')) {
    raiseAlert('provider_outage', `every approved route for task=${task} is failing (${err.code})`);
  }
  throw err;
}

// ── JSON helpers ─────────────────────────────────────────────────────────────

export interface JsonOptions extends ChatOptions {
  /** Return null when the value is acceptable, or a short reason when it is not. */
  validate?: (value: any) => string | null;
}

async function parseOrRepair<T>(
  first: ChatResult,
  run: (fix: ChatMessage[]) => Promise<ChatResult>,
  baseMessages: ChatMessage[],
  validate?: (v: any) => string | null,
): Promise<{ value: T; result: ChatResult }> {
  const check = (text: string): { value?: T; problem?: string } => {
    const value = safeParse<T>(text);
    if (value === undefined) return { problem: 'not valid JSON' };
    const invalid = validate?.(value);
    return invalid ? { problem: invalid } : { value };
  };
  const one = check(first.text);
  if (one.value !== undefined) return { value: one.value, result: first };

  console.warn(`[ai] JSON ${one.problem} from ${first.provider}/${first.model} — one corrective retry`);
  const retry = await run([
    ...baseMessages,
    { role: 'assistant', content: first.text.slice(0, 12_000) },
    {
      role: 'user',
      content:
        `Your previous reply was rejected (${one.problem}). Re-send the SAME content as one complete, strictly valid JSON object ` +
        'matching the requested structure. No markdown fences, no commentary; escape backslashes inside strings as \\\\ and quotes as \\".',
    },
  ]);
  const two = check(retry.text);
  if (two.value !== undefined) return { value: two.value, result: retry };
  throw new AiError(two.problem === 'not valid JSON' ? 'INVALID_RESPONSE' : 'SCHEMA_VALIDATION_FAILED', {
    provider: retry.provider,
    model: retry.model,
    detail: `${two.problem}: ${retry.text.slice(0, 200)}`,
  });
}

async function chatJSONResult<T>(messages: ChatMessage[], opts: JsonOptions): Promise<{ value: T; result: ChatResult }> {
  const { validate, ...rest } = opts;
  const first = await execute({ kind: 'json', messages }, rest);
  return parseOrRepair<T>(
    first,
    (fix) => execute({ kind: 'json', messages: fix }, { ...rest, label: `${rest.label || 'chatJSON'}:jsonfix` }),
    messages,
    validate,
  );
}

// ── The facade ───────────────────────────────────────────────────────────────

export const ai = {
  /** Free-form chat → ChatResult (text + usage). */
  chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResult> {
    return execute({ kind: opts.json ? 'json' : 'text', messages }, opts);
  },

  /** Single prompt → plain text. */
  async text(prompt: string, opts: ChatOptions = {}): Promise<string> {
    const res = await execute({ kind: 'text', messages: [{ role: 'user', content: prompt }] }, opts);
    return res.text;
  },

  /**
   * Chat parsed as JSON. One corrective retry shows the model its own broken
   * output; a second failure is INVALID_RESPONSE (or SCHEMA_VALIDATION_FAILED
   * when `validate` rejected the shape).
   */
  async chatJSON<T = any>(messages: ChatMessage[], opts: JsonOptions = {}): Promise<T> {
    return (await chatJSONResult<T>(messages, opts)).value;
  },

  /** chatJSON plus the route that answered (provider, model, usage) — for audit trails. */
  chatJSONResult<T = any>(messages: ChatMessage[], opts: JsonOptions = {}): Promise<{ value: T; result: ChatResult }> {
    return chatJSONResult<T>(messages, opts);
  },

  /** Image understanding → ChatResult. */
  async vision(prompt: string, images: VisionImage[], opts: ChatOptions & { system?: string } = {}): Promise<ChatResult> {
    const prepared = await prepareImages(images);
    return execute({ kind: 'vision', prompt, images: prepared, system: opts.system, json: !!opts.json }, opts);
  },

  /** OCR helper: vision → plain text. */
  async visionText(prompt: string, images: VisionImage[], opts: ChatOptions = {}): Promise<string> {
    const res = await this.vision(prompt, images, opts);
    return res.text;
  },

  /** Live check of the primary route for the generation task. */
  async health(): Promise<HealthResult> {
    const { routes, skipped } = resolveRoutes('generation', { vision: false, json: false });
    if (!routes.length) return { ok: false, message: `No approved AI route: ${skipped.join('; ')}` };
    const r = routes[0];
    const status = await getAdapter(r.cfg.name).healthCheck(r.entry.id);
    return { ok: status.ok, message: `${r.key}: ${status.message}` };
  },
};
