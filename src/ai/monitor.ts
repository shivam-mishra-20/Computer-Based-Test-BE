/**
 * What the gateway has seen, per route, since this process started — and the
 * alerts an operator must not miss.
 *
 * Counters are in-process (cheap, always available); alerts are also written
 * to the AiAlert collection so they survive a restart and show on the admin
 * health page. The provider's own rate-limit headers are kept verbatim: they
 * are the only authoritative statement of the account's remaining quota.
 */
import { redactSecrets, type AiError, type AiErrorCode } from './errors';

export interface RouteMetrics {
  requests: number;
  ok: number;
  errors: Partial<Record<AiErrorCode, number>>;
  failoversFrom: number;
  latencies: number[];
  tokens: number;
  lastOkAt?: string;
  lastError?: { code: AiErrorCode; at: string; detail?: string };
  rateLimit?: { headers: Record<string, string>; at: string };
}

export type AlertKind =
  | 'provider_outage'
  | 'model_unavailable'
  | 'credentials_rejected'
  | 'quota_exhausted'
  | 'paid_route_blocked'
  | 'grading_failures'
  | 'stalled_jobs'
  | 'health_check_failed';

export interface AiAlertRecord {
  kind: AlertKind;
  route?: string;
  message: string;
  at: string;
}

const metrics = new Map<string, RouteMetrics>();
const recentAlerts: AiAlertRecord[] = [];
/** One alert per kind+route per window: a dead route must not flood the log. */
const lastAlertAt = new Map<string, number>();
const ALERT_WINDOW_MS = 10 * 60_000;

function m(route: string): RouteMetrics {
  let r = metrics.get(route);
  if (!r) {
    r = { requests: 0, ok: 0, errors: {}, failoversFrom: 0, latencies: [], tokens: 0 };
    metrics.set(route, r);
  }
  return r;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

export const monitor = {
  ok(route: string, latencyMs: number, tokens: number): void {
    const r = m(route);
    r.requests += 1;
    r.ok += 1;
    r.tokens += tokens;
    r.latencies.push(latencyMs);
    if (r.latencies.length > 200) r.latencies.shift();
    r.lastOkAt = new Date().toISOString();
  },

  error(route: string, err: AiError): void {
    const r = m(route);
    r.requests += 1;
    r.errors[err.code] = (r.errors[err.code] || 0) + 1;
    r.lastError = { code: err.code, at: new Date().toISOString(), detail: err.detail };
    const alertFor: Partial<Record<AiErrorCode, AlertKind>> = {
      MODEL_RETIRED: 'model_unavailable',
      MODEL_NOT_FOUND: 'model_unavailable',
      INVALID_API_KEY: 'credentials_rejected',
      QUOTA_EXHAUSTED: 'quota_exhausted',
      PAID_MODEL_BLOCKED: 'paid_route_blocked',
    };
    const kind = alertFor[err.code];
    if (kind) raiseAlert(kind, `${err.code} on ${route}: ${err.detail || err.message}`, route);
  },

  failover(fromRoute: string): void {
    m(fromRoute).failoversFrom += 1;
  },

  rateLimit(route: string, headers: Record<string, string>): void {
    if (Object.keys(headers).length) m(route).rateLimit = { headers, at: new Date().toISOString() };
  },

  snapshot(): Record<string, Omit<RouteMetrics, 'latencies'> & { p50Ms: number | null; p95Ms: number | null }> {
    const out: Record<string, any> = {};
    for (const [route, r] of metrics) {
      const { latencies, ...rest } = r;
      out[route] = { ...rest, p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95) };
    }
    return out;
  },

  alerts(): AiAlertRecord[] {
    return [...recentAlerts];
  },

  /** Tests only. */
  reset(): void {
    metrics.clear();
    recentAlerts.length = 0;
    lastAlertAt.clear();
  },
};

export function raiseAlert(kind: AlertKind, message: string, route?: string): void {
  const key = `${kind}:${route || ''}`;
  const now = Date.now();
  if (now - (lastAlertAt.get(key) || 0) < ALERT_WINDOW_MS) return;
  lastAlertAt.set(key, now);
  const record: AiAlertRecord = { kind, route, message: redactSecrets(message).slice(0, 500), at: new Date(now).toISOString() };
  recentAlerts.push(record);
  if (recentAlerts.length > 100) recentAlerts.shift();
  console.error(`[ai:alert] ${kind}${route ? ` (${route})` : ''}: ${record.message}`);
  persistAlert(record);
}

function persistAlert(record: AiAlertRecord): void {
  try {
    // Lazy: the gateway must load in scripts and tests with no database.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mongoose = require('mongoose');
    if (mongoose.connection?.readyState !== 1) return;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const AiAlert = require('../models/AiAlert').default;
    AiAlert.create(record).catch(() => undefined);
  } catch {
    /* alerts are best-effort; the console line above is the floor */
  }
}
