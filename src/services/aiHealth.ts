/**
 * AI health — what an administrator (and the boot log) can see about the AI
 * gateway, without a single secret in it.
 *
 *   logAiConfigAtBoot()       one block at startup: routes per task, refused
 *                             flags, Gemini status. An empty route is loud.
 *   aiHealthSnapshot()        config, routes, circuit breakers, per-route
 *                             metrics, provider quota headers, shared quota
 *                             usage, queues, recent alerts.
 *   runAiHealthChecks()       a live, minimal call per routed model; failures
 *                             raise alerts. Daily via scheduleAiHealthChecks().
 *
 * The daily check would have caught 2026-10-07 (NVIDIA retired both models
 * and nothing noticed for 24 days).
 */
import {
  aiConfig,
  breaker,
  complianceNotices,
  configWarnings,
  expiringModels,
  geminiRoutable,
  getAdapter,
  limitScope,
  monitor,
  MODEL_REGISTRY,
  PROVIDER_NAMES,
  raiseAlert,
  rateLimiter,
  resolveRoutes,
} from '../ai';
import type { AiTask } from '../ai';

const TASKS: AiTask[] = ['generation', 'fast', 'vision'];

export function logAiConfigAtBoot(): void {
  try {
    for (const w of configWarnings()) console.warn(`⚠️ [ai] ${w}`);
    for (const n of complianceNotices()) console.warn(`⚠️ [ai] ${n}`);
    for (const m of expiringModels(30)) {
      console.warn(
        m.expired
          ? `⚠️ [ai] ${m.provider}:${m.id} was withdrawn after ${m.expiresOn}; it is no longer routed.`
          : `⚠️ [ai] ${m.provider}:${m.id} is withdrawn after ${m.expiresOn} (${m.daysLeft} day(s) left); routing will drop it automatically.`,
      );
    }
    for (const task of TASKS) {
      const { routes, skipped } = resolveRoutes(task, { vision: task === 'vision', json: false });
      if (routes.length) console.log(`✅ [ai] ${task}: ${routes.map((r) => r.key).join(' → ')}`);
      else console.error(`❌ [ai] ${task}: NO approved route (${skipped.join('; ')}) — features using it will fail`);
    }
    console.log(`ℹ️ [ai] gemini routable=${geminiRoutable()} (under-18 terms) · paid inference: disabled in code`);
  } catch (err) {
    console.error('[ai] could not describe the AI configuration:', (err as Error).message);
  }
}

export async function aiHealthSnapshot() {
  const providers = PROVIDER_NAMES.map((name) => {
    const cfg = aiConfig.providers[name];
    return {
      name,
      enabled: cfg.enabled,
      credentialsConfigured: !!cfg.apiKey,
      routable: name === 'gemini' ? geminiRoutable() : cfg.enabled && !!cfg.apiKey,
      restriction: name === 'gemini' ? 'Gemini API terms prohibit services directed at under-18s; disabled unless authorized in writing.' : undefined,
      models: cfg.models,
      limits: cfg.limits,
      freePlanCeiling: cfg.freePlan,
    };
  });
  const routes: Record<string, string[]> = {};
  const quota: Record<string, unknown> = {};
  for (const task of TASKS) {
    const { routes: r, skipped } = resolveRoutes(task, { vision: task === 'vision', json: false });
    routes[task] = r.length ? r.map((x) => x.key) : [`(none: ${skipped.join('; ')})`];
    for (const route of r) {
      if (quota[route.key]) continue;
      try {
        quota[route.key] = await rateLimiter.usage(limitScope(route.cfg, route.entry.id));
      } catch {
        quota[route.key] = { error: 'unavailable' };
      }
    }
  }
  let queues: unknown = {};
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    queues = await require('../queues/aiQueues').aiQueueStats();
  } catch (err) {
    queues = { error: (err as Error).message };
  }
  let storedAlerts: unknown[] = [];
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const AiAlert = require('../models/AiAlert').default;
    storedAlerts = await AiAlert.find({}).sort({ at: -1 }).limit(50).lean();
  } catch {
    /* no database in this process */
  }
  return {
    generatedAt: new Date().toISOString(),
    paidInference: 'disabled in code',
    warnings: configWarnings(),
    compliance: complianceNotices(),
    groqZeroDataRetention: aiConfig.groq.zeroDataRetentionConfirmed ? 'confirmed by operator' : 'not confirmed',
    expiringModels: expiringModels(30),
    providers,
    routes,
    featureProviders: aiConfig.featureProviders,
    allowlist: MODEL_REGISTRY.map((m) => ({
      provider: m.provider,
      id: m.id,
      tasks: m.tasks,
      capabilities: m.capabilities,
      preview: !!m.preview,
      verifiedAt: m.verifiedAt,
      expiresOn: m.expiresOn,
      zeroCostBasis: m.zeroCostBasis,
      listPricePerM: m.listPricePerM,
      dataPolicy: m.dataPolicy,
    })),
    breakers: breaker.snapshot(),
    metrics: monitor.snapshot(),
    quota,
    queues,
    alerts: storedAlerts.length ? storedAlerts : monitor.alerts(),
  };
}

export async function runAiHealthChecks(): Promise<Array<{ route: string; ok: boolean; latencyMs: number; errorCode?: string; message: string }>> {
  const seen = new Set<string>();
  const out: Array<{ route: string; ok: boolean; latencyMs: number; errorCode?: string; message: string }> = [];
  for (const task of TASKS) {
    for (const route of resolveRoutes(task, { vision: task === 'vision', json: false }).routes) {
      if (seen.has(route.key)) continue;
      seen.add(route.key);
      const status = await getAdapter(route.cfg.name).healthCheck(route.entry.id);
      out.push({ route: route.key, ok: status.ok, latencyMs: status.latencyMs, errorCode: status.errorCode, message: status.message });
      if (!status.ok) raiseAlert('health_check_failed', `${route.key}: ${status.errorCode || ''} ${status.message}`, route.key);
    }
  }
  if (!out.length) raiseAlert('health_check_failed', 'No approved AI route is configured for any task.');
  return out;
}

/** Daily live check at 06:10 IST, on the instance that runs scheduled jobs. */
export function scheduleAiHealthChecks(): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cron = require('node-cron');
    cron.schedule(
      '10 6 * * *',
      () => {
        runAiHealthChecks()
          .then((r) => console.log(`[ai] daily health check: ${r.filter((x) => x.ok).length}/${r.length} routes healthy`))
          .catch((err) => console.error('[ai] daily health check failed to run:', (err as Error).message));
      },
      { timezone: 'Asia/Kolkata' },
    );
    console.log('✅ [ai] daily provider health check scheduled (06:10 IST)');
  } catch (err) {
    console.error('[ai] could not schedule the daily health check:', (err as Error).message);
  }
}
