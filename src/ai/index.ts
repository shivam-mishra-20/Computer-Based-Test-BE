/**
 * AI engine barrel. Import the gateway from here:
 *
 *   import { ai, pickModel } from '../ai';
 *   const paper = await ai.chatJSON(messages, { model: pickModel('generation'), label: 'paper' });
 *   const text = await ai.visionText(prompt, [{ data: buffer, mimeType }], { label: 'ocr' });
 *
 * Providers (Groq, OpenRouter, Gemini), the zero-cost allowlist, routing,
 * failover, rate limits, circuit breakers and usage metering all live behind
 * this facade. Features never import a vendor client.
 */
export { ai, resolveRoutes, getAdapter, setProviderFetch, prepareImages, runnerRouteEnv, PROVIDER_SECRET_ENV } from './gateway';
export type { JsonOptions, Route } from './gateway';
export { aiConfig, complianceNotices, configWarnings, geminiRoutable, paidAllowed, PROVIDER_NAMES } from './config';
export { MODEL_REGISTRY, daysUntilExpiry, expiringModels, findModel, isExpired, isForbiddenModel } from './modelRegistry';
export type { ExpiringModel, ModelEntry } from './modelRegistry';
export { runBatch } from './batch';
export { pickModel } from './models';
export type { AiTask, ProviderName } from './config';
export { safeParse, parseArray, parseObject, stripReasoning, fixLatexBackslashes } from './json';
export { logAICall, estimateCostUSD } from './logging';
export { promptRegistry } from './promptRegistry';
export type { PromptTemplate, PromptTask } from './promptRegistry';
export { AiError, AiProviderError, isPermanentProviderFailure, userMessageFor, redactSecrets } from './errors';
export type { AiErrorCode } from './errors';
export { runWithAiContext, currentAiContext } from './context';
export type { AiCallContext } from './context';
export { breaker, createMemoryBreakerStore, createRedisBreakerStore } from './circuitBreaker';
export type { BreakerStore, BreakerRecord } from './circuitBreaker';
export { monitor, raiseAlert } from './monitor';
export { rateLimiter, limitScope, keyFingerprint } from './rateLimiter';
export type {
  AIProvider,
  ChatMessage,
  ChatOptions,
  ChatResult,
  ChatRole,
  HealthResult,
  Usage,
  VisionImage,
  AiFeatureKey,
} from './types';
