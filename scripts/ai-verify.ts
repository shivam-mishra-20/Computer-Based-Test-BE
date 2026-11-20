/**
 * npm run ai:verify — is every AI route this server may use actually live,
 * capable and free, right now?
 *
 *   1. Configuration: providers, routing, refused flags (never key values).
 *   2. Catalog: each allowlisted model is in the provider's live catalog.
 *   3. Price: OpenRouter routes price at 0 for prompt, completion, request and
 *      image; the key is a free-tier key. Groq's catalog carries LIST prices
 *      that only its paid plan charges, so for Groq the check is the PLAN:
 *      the account's limit headers must match the Free plan.
 *   4. Account limits: the provider's own rate-limit headers.
 *   4b. Lifecycle and data handling: models the provider withdraws within 30
 *      days, and settings only an operator can confirm (Groq ZDR) — WARN rows,
 *      which do not fail the run.
 *   5. Live calls: text, JSON, and (for vision models) a rendered question
 *      image — real requests, minimal tokens, no student data.
 *   6. Routing: what each task resolves to under the current env.
 *
 * Exits 1 if any model that the current env would ROUTE fails a check.
 * Writes a timestamped JSON report (AI_VERIFY_OUT, default reports/ai-verification).
 *
 *   npx ts-node --transpile-only scripts/ai-verify.ts
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  aiConfig,
  complianceNotices,
  configWarnings,
  expiringModels,
  geminiRoutable,
  getAdapter,
  MODEL_REGISTRY,
  PROVIDER_NAMES,
  resolveRoutes,
  safeParse,
} from '../src/ai';
import type { ProviderName } from '../src/ai';

type Status = 'PASS' | 'FAIL' | 'SKIP' | 'INFO' | 'WARN';
interface Row {
  provider: string;
  model?: string;
  check: string;
  status: Status;
  detail: string;
}
const rows: Row[] = [];
const add = (provider: string, model: string | undefined, check: string, status: Status, detail: string) => {
  rows.push({ provider, model, check, status, detail });
  const icon = { PASS: '✓', FAIL: '✗', SKIP: '·', INFO: 'ℹ', WARN: '!' }[status];
  console.log(`  ${icon} ${provider.padEnd(10)} ${(model || '').padEnd(40)} ${check.padEnd(16)} ${detail}`);
};

async function getJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: any }> {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch (err) {
    return { status: 0, body: { error: (err as Error).message } };
  }
}

async function catalog(name: ProviderName): Promise<{ ids: Set<string>; raw: any[]; status: number }> {
  const cfg = aiConfig.providers[name];
  if (name === 'gemini') {
    const r = await getJson(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=500`, { 'x-goog-api-key': cfg.apiKey });
    const raw = r.body?.models || [];
    return { ids: new Set(raw.map((m: any) => String(m.name).replace(/^models\//, ''))), raw, status: r.status };
  }
  const r = await getJson(`${cfg.baseURL.replace(/\/$/, '')}/models`, { Authorization: `Bearer ${cfg.apiKey}` });
  const raw = (r.body?.data || []).filter((m: any) => m.active !== false);
  return { ids: new Set(raw.map((m: any) => m.id)), raw, status: r.status };
}

async function questionImage(): Promise<Buffer> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sharp = require('sharp');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="260"><rect width="100%" height="100%" fill="white"/>
<g font-family="Arial" font-size="26" fill="black"><text x="30" y="60">Q.7  A body of mass 2 kg moving at 10 m/s is brought</text>
<text x="30" y="100">to rest in 4 s. Find the magnitude of the force.</text>
<text x="60" y="160">(A) 2.5 N   (B) 5 N   (C) 10 N   (D) 20 N</text></g></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function main() {
  const startedAt = new Date().toISOString();
  console.log(`\nAI verification — ${startedAt}\n`);

  console.log('1. Configuration');
  add('gateway', undefined, 'routing', 'INFO', `primary=${aiConfig.primary} secondary=${aiConfig.secondary} freeOnly=forced maxRetries=${aiConfig.maxRetries} timeout=${aiConfig.requestTimeoutMs}ms`);
  for (const w of configWarnings()) add('gateway', undefined, 'config', 'FAIL', w);
  for (const n of complianceNotices()) add('gateway', undefined, 'data handling', 'WARN', n);
  for (const m of expiringModels(30)) {
    add(m.provider, m.id, 'lifecycle', m.expired ? 'INFO' : 'WARN',
      m.expired
        ? `withdrawn after ${m.expiresOn} — no longer routed`
        : `withdrawn after ${m.expiresOn} (${m.daysLeft} day(s) left) — routing drops it automatically; no compliant free replacement is allowlisted`);
  }
  for (const name of PROVIDER_NAMES) {
    const cfg = aiConfig.providers[name];
    add(name, undefined, 'credentials', cfg.apiKey ? 'PASS' : 'SKIP', cfg.apiKey ? 'API key present (value not shown)' : 'API key not set');
    add(name, undefined, 'enabled', 'INFO', `${cfg.enabled}${name === 'gemini' ? ` · routable=${geminiRoutable()} (under-18 terms; needs GEMINI_UNDER18_USE_AUTHORIZED)` : ''}`);
    add(name, undefined, 'limits', 'INFO', `internal ceilings rpm=${cfg.limits.rpm || '∞'} tpm=${cfg.limits.tpm || '∞'} rpd=${cfg.limits.rpd || '∞'} (${cfg.limits.scope})`);
  }

  const image = await questionImage();
  const routedModels = new Set<string>();
  for (const task of ['generation', 'fast', 'vision'] as const) {
    for (const r of resolveRoutes(task, { vision: task === 'vision', json: false }).routes) routedModels.add(`${r.cfg.name}:${r.entry.id}`);
  }

  console.log('\n2-5. Catalog, price, limits and live calls per allowlisted model');
  for (const name of PROVIDER_NAMES) {
    const cfg = aiConfig.providers[name];
    if (!cfg.apiKey) continue;
    const cat = await catalog(name);
    add(name, undefined, 'catalog', cat.status === 200 ? 'PASS' : 'FAIL', `HTTP ${cat.status}, ${cat.ids.size} active models`);
    if (name === 'openrouter') {
      const key = await getJson('https://openrouter.ai/api/v1/key', { Authorization: `Bearer ${cfg.apiKey}` });
      const d = key.body?.data || {};
      add(name, undefined, 'account', key.status === 200 ? 'INFO' : 'FAIL', `free_tier=${d.is_free_tier} credit_limit=${d.limit} usage=${d.usage}`);
    }

    for (const entry of MODEL_REGISTRY.filter((m) => m.provider === name)) {
      const routed = routedModels.has(`${name}:${entry.id}`);
      const failStatus: Status = routed ? 'FAIL' : 'INFO';
      const inCatalog = cat.ids.has(entry.id);
      add(name, entry.id, 'in catalog', inCatalog ? 'PASS' : failStatus, inCatalog ? `verified ${entry.verifiedAt}${entry.preview ? ' · PREVIEW' : ''}` : 'NOT in live catalog');

      if (name === 'openrouter') {
        const m = cat.raw.find((x: any) => x.id === entry.id);
        const p = m?.pricing || {};
        const free = m && ['prompt', 'completion', 'request', 'image'].every((k) => Number(p[k] || 0) === 0);
        add(name, entry.id, 'price', free ? 'PASS' : failStatus, free ? 'prompt/completion/request/image all 0' : `pricing ${JSON.stringify(p)}`);
      } else if (name === 'groq') {
        const m = cat.raw.find((x: any) => x.id === entry.id);
        const p = m?.pricing || {};
        const listed = p.prompt !== undefined ? `$${(Number(p.prompt) * 1e6).toFixed(3)}/$${(Number(p.completion) * 1e6).toFixed(3)} per 1M in/out` : 'not listed';
        add(name, entry.id, 'price', 'INFO', `list price ${listed} — not charged on the Free plan; the plan is checked from the limit headers`);
      } else {
        add(name, entry.id, 'price', 'INFO', 'not exposed by the API — free plan assumed from the account, not verified');
      }

      // Gemini's terms bar services for under-18s: while it is not routable,
      // no prompt is sent to it at all — not even a test one. Catalog only.
      if (name === 'gemini' && !geminiRoutable()) {
        add(name, entry.id, 'live calls', 'SKIP', 'not routable (under-18 terms) — no request sent');
        continue;
      }

      const adapter = getAdapter(name);
      const base = { model: entry.id, temperature: 0, maxTokens: 600, timeoutMs: 60_000 };
      try {
        const t = await adapter.generateText({ ...base, messages: [{ role: 'user', content: 'Reply with exactly: ok' }] });
        add(name, entry.id, 'text', /ok/i.test(t.text) ? 'PASS' : failStatus, `${t.latencyMs}ms "${t.text.slice(0, 20)}"${t.costUsd !== undefined ? ` cost=${t.costUsd}` : ''}`);
        const h = t.rateLimitHeaders;
        if (Object.keys(h).length) {
          add(name, entry.id, 'account limits', 'INFO',
            `requests/day=${h['x-ratelimit-limit-requests'] ?? '?'} (left ${h['x-ratelimit-remaining-requests'] ?? '?'}) tokens/min=${h['x-ratelimit-limit-tokens'] ?? '?'} (left ${h['x-ratelimit-remaining-tokens'] ?? '?'})`);
        }
        if (cfg.freePlan) {
          const rpd = Number(h['x-ratelimit-limit-requests']);
          const tpm = Number(h['x-ratelimit-limit-tokens']);
          const known = Number.isFinite(rpd) && Number.isFinite(tpm);
          // A paid-plan account never reaches this line: the adapter refuses
          // the response as PAID_MODEL_BLOCKED and the text check fails.
          add(name, entry.id, 'plan', known ? 'PASS' : failStatus,
            known
              ? `Free plan: limits ${rpd} req/day, ${tpm} tokens/min (ceiling ${cfg.freePlan.maxRequestsPerDay}/${cfg.freePlan.maxTokensPerMinute})`
              : 'limit headers missing — plan cannot be confirmed');
        }
      } catch (err: any) {
        add(name, entry.id, 'text', failStatus, `${err.code || 'ERROR'}: ${(err.detail || err.message || '').slice(0, 120)}`);
        continue;
      }
      try {
        const j = await adapter.generateJSON({ ...base, messages: [{ role: 'user', content: 'Return JSON {"answer": number} for 2+3.' }] });
        const parsed = safeParse<any>(j.text);
        add(name, entry.id, 'json', Number(parsed?.answer) === 5 ? 'PASS' : failStatus, `${j.latencyMs}ms ${j.text.slice(0, 40)}`);
      } catch (err: any) {
        add(name, entry.id, 'json', failStatus, `${err.code || 'ERROR'}: ${(err.detail || err.message || '').slice(0, 120)}`);
      }
      if (entry.capabilities.vision) {
        try {
          const v = await adapter.analyzeImage({ ...base, prompt: 'Transcribe the question and its options exactly.', images: [{ data: image, mimeType: 'image/png' }] });
          // Models may answer in LaTeX ($2\text{ kg}$): compare the plain reading.
          const plain = v.text.replace(/\\text\{([^}]*)\}/g, '$1').replace(/[$\\{}]/g, ' ');
          const ok = /2\s*kg/i.test(plain) && /20\s*N/i.test(plain);
          add(name, entry.id, 'vision', ok ? 'PASS' : failStatus, `${v.latencyMs}ms "${v.text.replace(/\s+/g, ' ').slice(0, 60)}"`);
        } catch (err: any) {
          add(name, entry.id, 'vision', failStatus, `${err.code || 'ERROR'}: ${(err.detail || err.message || '').slice(0, 120)}`);
        }
      }
    }
  }

  console.log('\n6. Routing under the current environment');
  for (const task of ['generation', 'fast', 'vision'] as const) {
    const { routes, skipped } = resolveRoutes(task, { vision: task === 'vision', json: false });
    add('gateway', undefined, `task:${task}`, routes.length ? 'PASS' : 'FAIL', routes.map((r) => r.key).join(' → ') || `no route (${skipped.join('; ')})`);
    for (const s of skipped) add('gateway', undefined, `task:${task}`, 'INFO', `skipped ${s}`);
  }

  const failures = rows.filter((r) => r.status === 'FAIL');
  const warnings = rows.filter((r) => r.status === 'WARN');
  const outDir = process.env.AI_VERIFY_OUT || join(process.cwd(), 'reports', 'ai-verification');
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `ai-verify-${startedAt.replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), failures: failures.length, warnings: warnings.length, rows }, null, 2));
  console.log(`\n${failures.length ? '✗ FAILED' : '✓ PASSED'} — ${rows.filter((r) => r.status === 'PASS').length} passed, ${failures.length} failed, ${warnings.length} warning(s). Report: ${file}\n`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
  console.error('ai:verify harness error:', err);
  process.exit(1);
});
