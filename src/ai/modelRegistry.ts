/**
 * The allowlist: every model the gateway may route to, and what it was
 * verified to do.
 *
 * ── Why a code list and not env ─────────────────────────────────────────────
 * Env chooses among these; it cannot add to them. A model reaches production
 * only through a reviewed change here, recorded with the evidence that it is
 * free, active and capable. `npm run ai:verify` re-checks every entry against
 * the live catalogs and fails if one has gone paid, missing or stale.
 *
 * Adding a model:
 *   1. Confirm it in the provider catalog (and for OpenRouter, that the
 *      `:free` route prices at 0 for prompt, completion, request and image).
 *   2. Run a real text / JSON / image call through `npm run ai:verify`.
 *   3. Add the entry with the verification date, the upstream data terms, the
 *      catalog's expiration date (if any) and why it is free (zeroCostBasis).
 *
 * Never add an NVIDIA-hosted or NVIDIA-family model (retired twice in 2026),
 * and never `openrouter/free` (it routes to whatever is free that day).
 */
import type { AiTask, ProviderName } from './config';

export interface ModelCapabilities {
  text: boolean;
  /** `response_format: json_object` honoured. */
  json: boolean;
  vision: boolean;
}

export interface ModelEntry {
  provider: ProviderName;
  id: string;
  capabilities: ModelCapabilities;
  /** Tasks this model is approved for. */
  tasks: AiTask[];
  contextTokens: number;
  /** USD per 1M tokens. The allowlist only admits 0. */
  pricing: { inputPerM: 0; outputPerM: 0 };
  /** ISO timestamp of the last live verification. */
  verifiedAt: string;
  /** What is known about prompt retention / training, and how it is enforced. */
  dataPolicy: string;
  /** Provider marks it preview / may change without notice. */
  preview?: boolean;
  /**
   * Last day (UTC, inclusive) the provider will serve this model, from its
   * catalog's `expiration_date`. From the next day the router stops choosing
   * it, so a withdrawn model never becomes a wave of 404s. `npm run ai:verify`
   * and the health page warn 30 days ahead.
   */
  expiresOn?: string;
  /**
   * Why this route costs nothing. 'free-variant': the provider prices this
   * exact id at 0 (OpenRouter `:free`). 'free-plan': the model has a list
   * price and is free ONLY while the account stays on the provider's free plan
   * (Groq). The gateway watches the account's limit headers for a plan change.
   */
  zeroCostBasis: 'free-variant' | 'free-plan';
  /** Provider list price (USD per 1M tokens) — what a plan change would start charging. */
  listPricePerM?: { input: number; output: number };
  /** Extra request-body fields this model needs (reasoning control etc.). */
  requestExtras?: Record<string, unknown>;
}

export const MODEL_REGISTRY: ModelEntry[] = [
  {
    provider: 'groq',
    id: 'openai/gpt-oss-120b',
    capabilities: { text: true, json: true, vision: false },
    tasks: ['generation', 'fast'],
    contextTokens: 131_072,
    pricing: { inputPerM: 0, outputPerM: 0 },
    verifiedAt: '2026-10-31T06:40:00Z',
    zeroCostBasis: 'free-plan',
    // Groq catalog `pricing`, read 2026-11-03 — charged only on the Developer plan.
    listPricePerM: { input: 0.15, output: 0.6 },
    dataPolicy:
      'Groq API, Free plan. Groq does not retain inference inputs/outputs by default; it may log them for up to 30 days for reliability or abuse investigation unless Zero Data Retention is switched on (console → Settings → Data Controls; org admin only, no API flag). Checked 2026-11-03.',
    // gpt-oss reasons before answering; low effort keeps it inside the
    // 8k-tokens/minute free allowance. The answer arrives in `content`.
    requestExtras: { reasoning_effort: 'low' },
  },
  {
    provider: 'groq',
    id: 'openai/gpt-oss-20b',
    capabilities: { text: true, json: true, vision: false },
    tasks: ['fast', 'generation'],
    contextTokens: 131_072,
    pricing: { inputPerM: 0, outputPerM: 0 },
    verifiedAt: '2026-10-31T06:40:00Z',
    zeroCostBasis: 'free-plan',
    listPricePerM: { input: 0.075, output: 0.3 },
    dataPolicy: 'Groq API, Free plan. Same terms as gpt-oss-120b.',
    requestExtras: { reasoning_effort: 'low' },
  },
  {
    provider: 'groq',
    id: 'qwen/qwen3.8-27b',
    capabilities: { text: true, json: true, vision: true },
    tasks: ['vision', 'fast'],
    contextTokens: 131_072,
    pricing: { inputPerM: 0, outputPerM: 0 },
    verifiedAt: '2026-10-31T06:40:00Z',
    zeroCostBasis: 'free-plan',
    listPricePerM: { input: 0.8, output: 4 },
    dataPolicy: 'Groq API, Free plan. Same terms as gpt-oss-120b.',
    preview: true,
  },
  {
    provider: 'openrouter',
    id: 'dots-studio/dots-3-note-preview:free',
    capabilities: { text: true, json: true, vision: true },
    tasks: ['generation', 'fast', 'vision'],
    contextTokens: 512_000,
    pricing: { inputPerM: 0, outputPerM: 0 },
    verifiedAt: '2026-10-31T06:40:00Z',
    zeroCostBasis: 'free-variant',
    dataPolicy:
      'Served by AtlasCloud. Every request carries provider.data_collection="deny", so OpenRouter refuses to route it to an endpoint that stores or trains on prompts; verified live (200, cost 0).',
    preview: true,
    // OpenRouter catalog expiration_date (read 2026-11-03). No compliant free
    // replacement exists today: the only other non-NVIDIA free vision models
    // are gemma-4 :free, served solely by Google AI Studio (Gemini API terms:
    // under-18 ban, free-tier training), and inkling, which expires 2026-11-04.
    // After this date vision runs on Groq qwen3.8-27b alone.
    expiresOn: '2026-12-31',
    // A reasoning model: left on, it spent a 300-token budget on thinking and
    // returned an empty transcription. Disabled, the answer arrives (verified).
    requestExtras: { reasoning: { enabled: false } },
  },
  {
    provider: 'gemini',
    id: 'gemini-3.8-flash',
    capabilities: { text: true, json: true, vision: true },
    tasks: ['generation', 'fast', 'vision'],
    contextTokens: 1_000_000,
    pricing: { inputPerM: 0, outputPerM: 0 },
    verifiedAt: '2026-10-31T06:40:00Z',
    zeroCostBasis: 'free-plan',
    dataPolicy:
      'Gemini API free tier: Google may use inputs to improve its products, and the Additional Terms prohibit services directed at under-18s. Not routed unless GEMINI_UNDER18_USE_AUTHORIZED=true.',
  },
];

/** Hosts/families that must never be routed, whatever a registry edit says. */
const FORBIDDEN_MODEL = /(^|\/)nvidia\/|nemotron|^nim\/|^openrouter\/(free|auto)$/i;

export function isForbiddenModel(id: string): boolean {
  return FORBIDDEN_MODEL.test(id);
}

/** Past its last served day (UTC)? A model is usable through the whole of `expiresOn`. */
export function isExpired(entry: Pick<ModelEntry, 'expiresOn'>, now = Date.now()): boolean {
  if (!entry.expiresOn) return false;
  const end = Date.parse(`${entry.expiresOn}T23:59:59.999Z`);
  return Number.isFinite(end) && now > end;
}

/** Whole days left before the model is withdrawn (0 on its last day); null when no date is known. */
export function daysUntilExpiry(entry: Pick<ModelEntry, 'expiresOn'>, now = Date.now()): number | null {
  if (!entry.expiresOn) return null;
  const end = Date.parse(`${entry.expiresOn}T23:59:59.999Z`);
  return Number.isFinite(end) ? Math.max(0, Math.floor((end - now) / 86_400_000)) : null;
}

export interface ExpiringModel {
  provider: ProviderName;
  id: string;
  expiresOn: string;
  daysLeft: number;
  expired: boolean;
}

/** Allowlisted models withdrawn, or being withdrawn within `withinDays` — for health and ai:verify. */
export function expiringModels(withinDays = 30, now = Date.now()): ExpiringModel[] {
  const out: ExpiringModel[] = [];
  for (const m of MODEL_REGISTRY) {
    const daysLeft = daysUntilExpiry(m, now);
    if (daysLeft === null || !m.expiresOn) continue;
    const expired = isExpired(m, now);
    if (expired || daysLeft <= withinDays) out.push({ provider: m.provider, id: m.id, expiresOn: m.expiresOn, daysLeft, expired });
  }
  return out;
}

export function findModel(provider: ProviderName, id: string, now = Date.now()): ModelEntry | undefined {
  if (!id || isForbiddenModel(id)) return undefined;
  const entry = MODEL_REGISTRY.find((m) => m.provider === provider && m.id === id);
  if (!entry) return undefined;
  // Withdrawn by the provider: refused like an unknown model, so routing moves
  // to the next approved route instead of spending a request on a 404.
  if (isExpired(entry, now)) return undefined;
  if (entry.pricing.inputPerM !== 0 || entry.pricing.outputPerM !== 0) return undefined;
  // OpenRouter: only explicit `:free` variants. A bare slug can resolve to a
  // paid endpoint.
  if (provider === 'openrouter' && !id.endsWith(':free')) return undefined;
  return entry;
}
