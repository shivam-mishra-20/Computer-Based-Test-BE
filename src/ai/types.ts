/**
 * Provider-agnostic AI types. Feature code only ever sees these; the gateway
 * maps them onto whichever approved provider serves the call.
 */
import type { AiTask, ProviderName } from './config';
import type { ModelCapabilities } from './modelRegistry';

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface VisionImage {
  /** Raw bytes or base64. */
  data: Buffer | string;
  mimeType: string;
  /** Pixel size after preparation (prepareImages sets it) — sizes the token estimate. */
  width?: number;
  height?: number;
}

/** Which product feature a call serves — for usage metering and limits. */
export type AiFeatureKey =
  | 'grading'
  | 'question_paper'
  | 'ppt'
  | 'doubt_tutor'
  | 'ai_solve'
  | 'smart_import'
  | 'timetable'
  | 'explanations'
  | 'parent_summary'
  | 'question_generation'
  | 'marks_analysis'
  | 'other';

export interface ChatOptions {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  /** 'off' (default) asks reasoning models for the least deliberation they allow. */
  reasoning?: 'on' | 'off';
  /** Ask for a JSON object (response_format json_object where supported). */
  json?: boolean;
  /**
   * A task token from `pickModel()` ('task:generation' | 'task:fast' |
   * 'task:vision'). A raw model id is accepted only if it is in the allowlist
   * for the provider that serves the call; anything else is refused.
   */
  model?: string;
  /** Task to route by; overrides a task token in `model`. */
  task?: AiTask;
  /** Short call-site label for logs and the health dashboard. */
  label?: string;
  /** Product feature, for usage metering. Falls back to the ambient AI context. */
  feature?: AiFeatureKey;
  /** Absolute cap for this one call (ms). Also bounds waiting for rate capacity. */
  maxDurationMs?: number;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** How a call ended. Errors are thrown; these are the non-error endings. */
export type ChatStop = 'complete' | 'length' | 'content-filter';

export interface ChatResult {
  text: string;
  usage: Usage;
  provider: ProviderName;
  model: string;
  latencyMs: number;
  finishReason?: string;
  stop?: ChatStop;
  /** Characters the model spent reasoning (reported separately by the provider). */
  reasoningChars?: number;
  /** Reported cost in USD when the provider reports one (OpenRouter). Must be 0. */
  costUsd?: number;
  /** True when the secondary provider served this call. */
  failover?: boolean;
}

export interface HealthResult {
  ok: boolean;
  message: string;
}

// ── Provider adapter contract ────────────────────────────────────────────────

export interface GenerateInput {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  reasoning?: 'on' | 'off';
  timeoutMs: number;
}

export interface ImageInput extends Omit<GenerateInput, 'messages'> {
  prompt: string;
  images: VisionImage[];
  system?: string;
  json?: boolean;
}

/** One provider response, before routing bookkeeping. */
export interface AIResponse extends ChatResult {
  /** Rate-limit headers as the provider sent them (names lower-cased). */
  rateLimitHeaders: Record<string, string>;
}

export interface AIHealthStatus {
  provider: ProviderName;
  model: string;
  ok: boolean;
  latencyMs: number;
  errorCode?: string;
  message: string;
  checkedAt: string;
}

export interface AIProviderCapabilities {
  provider: ProviderName;
  models: Array<{ id: string; capabilities: ModelCapabilities; tasks: AiTask[] }>;
}

export interface AIProvider {
  readonly name: ProviderName;
  generateText(input: GenerateInput): Promise<AIResponse>;
  generateJSON(input: GenerateInput): Promise<AIResponse>;
  analyzeImage(input: ImageInput): Promise<AIResponse>;
  healthCheck(model: string): Promise<AIHealthStatus>;
  getCapabilities(): AIProviderCapabilities;
}
