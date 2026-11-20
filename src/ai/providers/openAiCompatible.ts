/**
 * One adapter for the three approved providers. Groq, OpenRouter and Gemini all
 * expose an OpenAI-compatible `/chat/completions`; what differs is policy, and
 * that lives in `providerExtras` below:
 *
 *   OpenRouter  every request pins zero price (`max_price` 0), refuses
 *               endpoints that store or train on prompts (`data_collection:
 *               "deny"`), never falls back to another endpoint, and ignores
 *               Google-hosted endpoints (the Gemini API's under-18 terms).
 *   Groq        reasoning models are asked for low effort (free allowance is
 *               8k tokens/min per model).
 *   Gemini      only reachable when geminiRoutable(); see config.ts.
 *
 * Plain fetch, no SDK: the rate-limit headers are the point, and one code path
 * for three vendors is easier to audit than three SDKs.
 */
import { aiConfig, type ProviderConfig, type ProviderName } from '../config';
import { MODEL_REGISTRY, findModel } from '../modelRegistry';
import { AiError, classifyHttpFailure, redactSecrets, toAiError } from '../errors';
import { stripReasoning } from '../json';
import type {
  AIHealthStatus,
  AIProvider,
  AIProviderCapabilities,
  AIResponse,
  ChatMessage,
  GenerateInput,
  ImageInput,
  VisionImage,
} from '../types';

type WireContent = string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
interface WireMessage {
  role: string;
  content: WireContent;
}

function toDataUrl(img: VisionImage): string {
  const b64 = Buffer.isBuffer(img.data) ? img.data.toString('base64') : String(img.data);
  return `data:${img.mimeType};base64,${b64}`;
}

/**
 * Request-body policy for a provider. Exported so the one caller outside the
 * gateway (the EPUB automation child process) sends exactly the same pins.
 */
/**
 * Does this response say the account has left the provider's free plan?
 *
 * Groq models carry a list price that the Free plan does not charge. An
 * account moves to the paid Developer plan once a payment method is added,
 * and from then on every call is billed — with nothing in the response body
 * saying so. The limit headers do say so: the Free plan reports 1,000
 * requests/day and 8,000 tokens/min per model, the Developer plan far more.
 * A higher limit therefore blocks the provider (PAID_MODEL_BLOCKED: the route
 * opens for the long cooldown and an operator alert is raised) — at the cost
 * of the one call that revealed it.
 */
export function paidPlanSignal(cfg: ProviderConfig, headers: Record<string, string>): string | null {
  const plan = cfg.freePlan;
  if (!plan) return null;
  const rpd = Number(headers['x-ratelimit-limit-requests']);
  const tpm = Number(headers['x-ratelimit-limit-tokens']);
  if (Number.isFinite(rpd) && plan.maxRequestsPerDay > 0 && rpd > plan.maxRequestsPerDay) {
    return `account reports ${rpd} requests/day (free plan allows ${plan.maxRequestsPerDay}) — the account appears to be on a paid plan`;
  }
  if (Number.isFinite(tpm) && plan.maxTokensPerMinute > 0 && tpm > plan.maxTokensPerMinute) {
    return `account reports ${tpm} tokens/min (free plan allows ${plan.maxTokensPerMinute}) — the account appears to be on a paid plan`;
  }
  return null;
}

export function providerPolicyBody(name: ProviderName, json: boolean): Record<string, unknown> {
  if (name === 'openrouter') {
    return {
      provider: {
        data_collection: 'deny',
        allow_fallbacks: false,
        require_parameters: json,
        max_price: { prompt: 0, completion: 0, request: 0, image: 0 },
        ignore: ['google-ai-studio', 'google-vertex'],
      },
      usage: { include: true },
    };
  }
  return {};
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p: any) => (typeof p === 'string' ? p : p?.text || ''))
      .join('');
  }
  return '';
}

export class OpenAiCompatibleProvider implements AIProvider {
  readonly name: ProviderName;

  constructor(private readonly cfg: ProviderConfig, private readonly fetchImpl: typeof fetch = fetch) {
    this.name = cfg.name;
  }

  /** Policy every request to this provider carries. */
  private providerExtras(json: boolean): Record<string, unknown> {
    return providerPolicyBody(this.name, json);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${this.cfg.apiKey}`,
      'Content-Type': 'application/json',
    };
    if (this.name === 'openrouter') h['X-Title'] = 'Abhigyan Gurukul';
    return h;
  }

  private async complete(
    model: string,
    messages: WireMessage[],
    opts: { temperature?: number; topP?: number; maxTokens?: number; json?: boolean; reasoning?: 'on' | 'off'; timeoutMs: number },
  ): Promise<AIResponse> {
    const entry = findModel(this.name, model);
    if (!entry) {
      // Never send a request for a model the allowlist does not hold.
      throw new AiError('PAID_MODEL_BLOCKED', {
        provider: this.name,
        model,
        message: `Model "${model}" is not in the verified zero-cost allowlist for ${this.name}.`,
      });
    }
    if (!this.cfg.apiKey) throw new AiError('INVALID_API_KEY', { provider: this.name, model, detail: 'API key not set' });

    const extras: Record<string, unknown> = { ...(entry.requestExtras || {}) };
    // Models default to the least deliberation they allow; a caller that asks
    // for reasoning gets medium effort in the provider's own dialect.
    if (opts.reasoning === 'on' && 'reasoning_effort' in extras) extras.reasoning_effort = 'medium';
    if (opts.reasoning === 'on' && 'reasoning' in extras) extras.reasoning = { effort: 'medium' };

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: opts.temperature ?? aiConfig.temperature,
      max_tokens: opts.maxTokens ?? aiConfig.maxTokens,
      ...(opts.topP != null ? { top_p: opts.topP } : {}),
      ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      ...extras,
      ...this.providerExtras(!!opts.json),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    const started = Date.now();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.baseURL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      throw toAiError(err, { provider: this.name, model });
    }

    const rateLimitHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      if (/ratelimit|retry-after/i.test(key)) rateLimitHeaders[key.toLowerCase()] = value;
    });
    const planChange = paidPlanSignal(this.cfg, rateLimitHeaders);
    if (planChange) {
      clearTimeout(timer);
      throw new AiError('PAID_MODEL_BLOCKED', { provider: this.name, model, detail: planChange });
    }

    let raw = '';
    try {
      raw = await res.text();
    } catch (err) {
      clearTimeout(timer);
      throw toAiError(err, { provider: this.name, model });
    }
    clearTimeout(timer);

    if (!res.ok) {
      const err = classifyHttpFailure(res.status, raw, {
        provider: this.name,
        model,
        retryAfter: res.headers.get('retry-after'),
      });
      (err as any).rateLimitHeaders = rateLimitHeaders;
      throw err;
    }

    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new AiError('INVALID_RESPONSE', { provider: this.name, model, detail: raw.slice(0, 300) });
    }
    // OpenRouter reports upstream failures inside a 200 body.
    if (data?.error) {
      const status = Number(data.error.code) || 502;
      throw classifyHttpFailure(status, JSON.stringify(data.error), { provider: this.name, model });
    }

    const choice = data?.choices?.[0];
    const message = choice?.message || {};
    const reasoning = String(message.reasoning || message.reasoning_content || '');
    const text = stripReasoning(contentText(message.content));
    const finishReason = choice?.finish_reason ? String(choice.finish_reason) : undefined;
    const costUsd = data?.usage?.cost != null ? Number(data.usage.cost) : undefined;

    // Zero-cost is checked on the way OUT as well as in: a reported cost
    // above zero means a route the allowlist thought free is not.
    if (costUsd !== undefined && costUsd > 0) {
      throw new AiError('PAID_MODEL_BLOCKED', {
        provider: this.name,
        model,
        detail: `provider reported cost ${costUsd} USD for a model listed as free`,
      });
    }

    return {
      text,
      usage: {
        promptTokens: Number(data?.usage?.prompt_tokens || 0),
        completionTokens: Number(data?.usage?.completion_tokens || 0),
        totalTokens: Number(data?.usage?.total_tokens || 0),
      },
      provider: this.name,
      model,
      latencyMs: Date.now() - started,
      finishReason,
      stop: finishReason === 'length' ? 'length' : finishReason === 'content_filter' ? 'content-filter' : 'complete',
      reasoningChars: reasoning.length,
      costUsd,
      rateLimitHeaders,
    };
  }

  private wire(messages: ChatMessage[], json: boolean): WireMessage[] {
    const out: WireMessage[] = messages.map((m) => ({ role: m.role, content: m.content }));
    // Providers' JSON mode expects the prompt itself to ask for JSON.
    if (json && !messages.some((m) => /json/i.test(m.content))) {
      out.unshift({ role: 'system', content: 'Respond with a single JSON object.' });
    }
    return out;
  }

  generateText(input: GenerateInput): Promise<AIResponse> {
    return this.complete(input.model, this.wire(input.messages, false), { ...input, json: false });
  }

  generateJSON(input: GenerateInput): Promise<AIResponse> {
    return this.complete(input.model, this.wire(input.messages, true), { ...input, json: true });
  }

  analyzeImage(input: ImageInput): Promise<AIResponse> {
    const entry = findModel(this.name, input.model);
    if (entry && !entry.capabilities.vision) {
      throw new AiError('UNSUPPORTED_CAPABILITY', { provider: this.name, model: input.model, detail: 'model is not approved for images' });
    }
    const messages: WireMessage[] = [];
    if (input.system) messages.push({ role: 'system', content: input.system });
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: input.prompt },
        ...input.images.map((img) => ({ type: 'image_url' as const, image_url: { url: toDataUrl(img) } })),
      ],
    });
    if (input.json && !/json/i.test(input.prompt + (input.system || ''))) {
      messages.unshift({ role: 'system', content: 'Respond with a single JSON object.' });
    }
    return this.complete(input.model, messages, { ...input, json: !!input.json });
  }

  async healthCheck(model: string): Promise<AIHealthStatus> {
    const started = Date.now();
    try {
      const res = await this.generateText({
        model,
        messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
        maxTokens: 64,
        temperature: 0,
        timeoutMs: Math.min(this.cfg.timeoutMs, 30_000),
      });
      return {
        provider: this.name,
        model,
        ok: true,
        latencyMs: Date.now() - started,
        message: `answered "${res.text.slice(0, 20)}"`,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      const e = toAiError(err, { provider: this.name, model });
      return {
        provider: this.name,
        model,
        ok: false,
        latencyMs: Date.now() - started,
        errorCode: e.code,
        message: redactSecrets(e.detail || e.message).slice(0, 200),
        checkedAt: new Date().toISOString(),
      };
    }
  }

  getCapabilities(): AIProviderCapabilities {
    return {
      provider: this.name,
      models: MODEL_REGISTRY.filter((m) => m.provider === this.name).map((m) => ({
        id: m.id,
        capabilities: m.capabilities,
        tasks: m.tasks,
      })),
    };
  }
}
