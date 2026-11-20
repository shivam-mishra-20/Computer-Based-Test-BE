# AI gateway (central-be/src/ai)

Replaced NVIDIA NIM + Ollama on 2026-10-31 → 2026-11-02. History: `NVIDIA_MIGRATION.md`.
Production-readiness pass 2026-11-03 → 2026-11-17: Groq plan/limits/ZDR, model expiry, shared
circuit breaker, persistent jobs, Redis-outage behaviour, load test — sections marked (11-17).

## How a call flows

```
feature code ── ai.chat / chatJSON / vision (task: generation | fast | vision)
   │
   ▼  resolveRoutes: primary → [same-provider fast model, generation only] → secondary
   │    keep only: enabled · key set · in the zero-cost allowlist · capable (image/JSON)
   │    Gemini only if GEMINI_ENABLED and GEMINI_UNDER18_USE_AUTHORIZED (both)
   ▼  drop models past their catalog expiration date (expiresOn)
   ▼  circuit breaker (per provider+key fingerprint+model, SHARED via Redis; local fallback)
   ▼  shared quota (Redis Lua, keyed by API-key fingerprint: rpm · tpm · rpd · tpd; local fallback)
   ▼  send (timeout) → retry transient (bounded) → fail over on provider-scoped errors
   ▼  monitor + alerts + AiUsageEvent token ledger
```

Errors leave as `AiError` with one of: `INVALID_API_KEY MODEL_NOT_FOUND MODEL_RETIRED
RATE_LIMITED QUOTA_EXHAUSTED PROVIDER_UNAVAILABLE TIMEOUT INVALID_RESPONSE
SCHEMA_VALIDATION_FAILED UNSUPPORTED_CAPABILITY SUBSCRIPTION_LIMIT_REACHED INVALID_REQUEST
PAID_MODEL_BLOCKED`, each with a user-safe message. Permanent codes are never retried.

## Zero-cost protection

- `src/ai/modelRegistry.ts` is the allowlist. Env picks among its entries; it cannot add one.
- NVIDIA ids, `nemotron`, `openrouter/free` and `openrouter/auto` are refused by pattern.
- OpenRouter: only explicit `:free` ids; every request carries
  `provider.max_price = 0` (prompt, completion, request, image), `data_collection: "deny"`,
  `allow_fallbacks: false`, and ignores Google-hosted endpoints.
- A provider-reported cost above 0 is treated as `PAID_MODEL_BLOCKED` (route opens, alert raised).
- (11-17) Groq models are free only on Groq's **Free plan** (the catalog lists Developer-plan
  prices: gpt-oss-120b $0.15/$0.60, gpt-oss-20b $0.075/$0.30, qwen3.8-27b $0.80/$4.00 per 1M
  in/out). An account moves to the paid plan when a payment method is added, and nothing in the
  response body says so — but the limit headers do. A response reporting more than the Free
  plan's 1,000 requests/day or 8,000 tokens/min (`GROQ_FREE_PLAN_MAX_RPD` / `_TPM`) is refused as
  `PAID_MODEL_BLOCKED` and closes **every** Groq model at once (one billed call, then none).
  `ai:verify` checks the plan on every run.
- `AI_FREE_ONLY=false` / `AI_ALLOW_PAID_FALLBACK=true` are refused and reported, not honoured.

## Provider / data-use matrix (verified 2026-11-03 and 2026-11-17, `npm run ai:verify`)

| Provider | Model | Tasks | Image | Notes on data |
|---|---|---|---|---|
| Groq | `openai/gpt-oss-120b` | generation | – | Free plan (headers: 1,000 req/day, 8,000 tok/min). Groq keeps no inference data by default but may log inputs/outputs up to 30 days for reliability/abuse **unless Zero Data Retention is on** — see below. |
| Groq | `openai/gpt-oss-20b` | fast, generation fallback | – | as above |
| Groq | `qwen/qwen3.8-27b` (preview) | vision | ✓ | as above; occasionally "over capacity" (503, retried) |
| OpenRouter | `dots-studio/dots-3-note-preview:free` (preview) | all; timetable first | ✓ | AtlasCloud; `data_collection: deny` enforced per request; cost reported 0. **Withdrawn after 2026-12-31** (catalog `expiration_date`). |
| Gemini | `gemini-3.8-flash` | – | ✓ | **Not routed.** Gemini API Additional Terms prohibit services directed at under-18s; free tier may use inputs. Needs written authorization + `GEMINI_UNDER18_USE_AUTHORIZED=true`. |

Prompts carry question text, the student's answer/doubt text and marks — not phones, emails or
parent contacts. Parent-summary prompts carry no name at all, only "your child" and the week's facts.
Images are re-encoded (EXIF dropped), capped at 2048 px, 5 per request.

## Groq: plan, limits, Zero Data Retention (11-17)

- **Free-plan limits** (console.groq.com/docs/rate-limits, read 2026-11-03; this account's headers
  match): per model **30 req/min, 1,000 req/day, 8,000 tokens/min, 200,000 tokens/day** — the same
  for gpt-oss-120b, gpt-oss-20b and qwen3.8-27b. The gateway now enforces tokens/day too
  (`GROQ_LIMIT_TPD`, default 180,000); before, a day's traffic could pass 200K and collect 429s.
- **Zero Data Retention** is an organization setting only an org admin can switch: Groq console →
  Settings → **Data Controls** → Zero Data Retention. There is no API flag and no API to read it.
  It disables only Groq batch and fine-tuning, which this platform does not use. After switching it
  on, set `GROQ_ZDR_CONFIRMED=true`; until then the health page and `ai:verify` report a WARN.

## Model lifecycle: dots-3 is withdrawn after 2026-12-31 (11-17)

- Registry entries carry the catalog `expiresOn`. From the next day `findModel` refuses the model,
  so routing moves on without a single 404; the boot log, `/api/ai-admin/health` and `ai:verify`
  warn 30 days ahead.
- **No compliant free replacement exists today** (OpenRouter catalog, 2026-11-03 and 11-17): the
  only non-NVIDIA free vision models are `google/gemma-4-31b-it:free` and
  `google/gemma-4-26b-a4b-it:free`, served solely by Google AI Studio (Gemini API terms: under-18
  ban, free-tier training — excluded like Gemini), and `thinkingmachines/inkling(-small):free`,
  which expired 2026-11-04. Groq has one vision model (qwen3.8-27b).
- After 2026-12-31 vision runs on **Groq qwen3.8-27b alone**. Measured on the two-grid timetable
  fixture (27 answer-key cells), live 2026-11-17: dots-3 **24/27** exact cells, date right, 13 s;
  qwen3.8-27b **10/27** exact (18 misread/shifted), date right, 5 s. Every extracted entry already
  requires admin review, so it degrades accuracy, not safety. Before the fix below qwen refused the
  timetable outright ("request too large"): image tokens were estimated at a flat 1,000, so
  `max_tokens` filled the 8,000-token Free-plan window. Images are now sized by their pixels.

## Free-tier capacity (measured, not promised)

Account limits observed in Groq headers: **8,000 tokens/min and 1,000 requests/day, per model**.
OpenRouter free accounts: **20 requests/min, 50/day, shared across all `:free` models**.

Load test (real gateway, fake provider enforcing those limits, 200 submissions × 3 written
answers + 40 tutor requests, BullMQ worker policy): 200/200 accepted instantly, 0 failed,
0 provider 429s, ≈15 graded answers/min, 600 answers drain in ≈38 min; tutor p50 58 s.
OpenRouter's 50/day was spent within ~2.5 minutes of load. Live burst: 10 gradings in 3.1 s.

### HTTP-level load test, 200 authenticated accounts (11-17)

Real server processes (`src/server.ts`: one API process + one separate AI worker process, platform
realm) on the `test` database (remote Atlas) and a local Redis, driven over HTTP from the same
laptop; a **mock** OpenAI-compatible provider for volume. Two organizations × 100 students, plus
a limited and an expired organization. Times are this laptop → Atlas over the internet; they
describe this setup, not production hardware.

| What | Result |
|---|---|
| Sign-in, 200 at once (bcrypt 10) | 200/200 ok · p50 3.6 s, p95 4.8 s · ≈40 logins/s (50 at a time: p50 0.66 s, ≈72/s) |
| Authenticated reads (`/auth/me`, 2,000 @ 200 concurrent) | 2,000/2,000 ok · 58 req/s · p50 3.1 s, p95 5.0 s |
| Exam submission burst, 200 students × 2 written answers, mock provider | 200/200 accepted · submit p50 22 s at 200 concurrent · **400/400 answers graded, 0 failed** · drained in 120 s (wait p50 94 s) · two orgs served evenly (p50 96 s vs 94 s) |
| Doubt Tutor, 100 at once (+20 repeats) | 100 × 202, repeats deduplicated · 100 drafts, all ready for review in 21 s |
| Timetable jobs | 6/6 completed (p50 4.6 s) · same Idempotency-Key → same job · per-user cap → 429 · another admin → 404 · cancel of a running job → cancelled |
| AI question generation (image) | 8/8 queue-backed jobs completed |
| Plan limit 5, 10 concurrent requests | exactly 5 × 200, 5 × 402 `PLAN_LIMIT_REACHED` (needs `ai:indexes` — see Deploy) |
| Expired subscription | AI write 423 `SUBSCRIPTION_READ_ONLY`; reads 200; exam submit 200 (allowed by design), AI grading paused |
| Provider daily quota exhausted for 45 s (40 students) | 0 failed · all 80 answers waited ≈124 s (the provider's retry-after) and were graded |
| Worker process killed mid-drain, restarted (60 students) | 120/120 graded, each answer once (round 1), metered once per attempt |
| Redis killed (30 students queued) | sign-in, reads, submit 200 · timetable served synchronously · all 60 queued answers graded after Redis returned |
| Free-tier limits enforced by the mock (Groq 30 rpm / 8k tpm / 1k rpd per model, OpenRouter 20 rpm / 50 rpd) | 50 students × 2 answers: 100/100 graded, 0 failed, 0 provider 429s (the gateway stays under the limits) · **≈19 graded answers/min** · drained in 314 s · wait p50 78 s, p95 5.2 min. A 200-student × 2-answer exam therefore takes **≈20 minutes** to fully grade on the free tier. |

Defects these runs found are fixed (see "Circuit breaker" and "Deploy"): a quota 429 used to
open every route for 15 minutes and fail the jobs behind it; the metering lock had no unique
index on the existing realm (9 of 10 passed a limit of 5); a submission burst made the metering
lock answer "busy" and "AI grading could not be started" on most answers (now retried in the
background for up to ~2 minutes); an expired subscription still started AI grading.

**200 simultaneous AI generations are not possible on free quotas.** 200 submissions are
*accepted* at once; they are *completed* at the providers' rate. Work is queued, metered and
deferred (`CapacityDeferred`, no attempt spent) until capacity returns.

## Circuit breaker — shared (11-17)

State lives in Redis (`aicb:<provider>:<key fingerprint>:<model>`), so every instance skips a dead
route as soon as one learns it, and after the cooldown exactly ONE instance gets the half-open
probe. Keyed by key fingerprint like the quota counters: a developer's rejected key never opens
production's circuit. If the Redis client is not `ready` (or a command fails) the decision is local
at once — no 5 s command timeout per AI call — and state is shared again when Redis answers.

What opens it: provider outages (`PROVIDER_UNAVAILABLE`, `TIMEOUT`, 5 in a row → 60 s) and
permanent route faults (retired model, rejected key, paid route → 15 min). **Not** quota: a 429
for an exhausted allowance holds the route through the shared limiter's cooldown instead (until
11-17 it opened the route for 15 minutes and every job in that window failed — load test). When
every route is circuit-open after an outage, the error says when the first may be probed
(`circuitOpen` + `retryAfterMs`) and queued work waits for it instead of failing.

## Persistent AI jobs (11-17)

| Work | Queue | Record | Client |
|---|---|---|---|
| Written-answer grading | `ai-grading` | `attempts.answers[].aiGrading` | unchanged |
| Doubt Tutor hints | `ai-doubt-tutor` | `doubttutordrafts` | unchanged |
| Explanations, tag suggestions | `ai-interactive` | `questionexplanations`, … | unchanged |
| AI question generation (PDF/image) | `ai-document-import` | `importbatches` (`kind: ai-generate`) | unchanged (`async=true` → poll) |
| Smart Import | `ai-document-import` | `importbatches` | unchanged (poll the batch) |
| Timetable extraction | `ai-timetable` | `aijobs` (`kind: timetable`) | `POST /api/schedule/extract-image?async=1` → 202 `{jobId}`; `GET`/`DELETE /api/schedule/extract-jobs/:jobId` |
| AI PPT, question papers | `pptPipelineQueue` (unchanged) | `aigenerations` | responses add `jobState` |

- **Uploads are staged**, not held in memory: tenant-aware private storage
  (`organizations/<org>/imports|schedule/<jobId>/…`, or the private no-organization namespace on the
  legacy deployment), deleted when the job finishes, fails or is cancelled. Redis carries ids only.
- **Restart-safe**: a job in BullMQ survives any process; a worker that dies mid-job is detected
  as stalled and the job re-runs (processors re-check their record first, so nothing is applied
  twice). A recovery sweep (boot + every 5 min, where workers run) re-queues records whose queue
  entry is gone — including written-answer gradings left `queued` — and fails the rest INTERRUPTED.
- **States**: every job view carries `jobState` — `queued | running | deferred | awaiting_input |
  completed | failed | cancelled` (`src/queues/jobState.ts`); each record's own fields are unchanged.
- **Idempotency**: `Idempotency-Key` (now allowed by CORS), or a hash of file + options: the same
  request returns the same job while it is unfinished (or, for the hash, finished < 10 min ago).
- **Dead letters**: BullMQ's failed set (30 days). `GET /api/ai-admin/dead-letters` lists the
  caller's OWN organization's; `POST …/:queue/:jobId/retry` re-queues grading / tutor / interactive
  jobs (their processors skip finished records). Timetable/document jobs are re-uploaded instead.
- **Cancellation**: a waiting job is removed at once; a running one finishes its current AI call and
  its result is discarded.
- **Without Redis** (`AI_QUEUE_ENABLED=false`/`REDIS_ENABLED=false`) jobs run in-process (not
  restart-safe, reported as `persistent: false`). `AI_PERSISTENT_JOBS=false` keeps document imports
  in-process even with Redis.

## When Redis goes down (11-17, measured)

Sign-in, reads and exam submission keep working (rate limiters pass on store errors). The quota
limiter and the breaker decide per process until Redis returns. An upload that needs a queue
(timetable, generation, Smart Import) gives up enqueueing at once and is served synchronously /
in-process instead of hanging; a submission's grading WAITS for Redis (fire-and-forget) and resumes
when it returns; if the process restarts meanwhile, the recovery sweep re-queues it.

## Railway — environment changes (production; needs approval)

Remove: every `NVIDIA_*`, `OLLAMA_*`, `AI_PROVIDER`.

Set (values from `.env.example`-style block in the local `.env`):

```
AI_PRIMARY_PROVIDER=groq
AI_SECONDARY_PROVIDER=openrouter
AI_FREE_ONLY=true
AI_ALLOW_PAID_FALLBACK=false
AI_QUEUE_ENABLED=true
AI_REQUEST_TIMEOUT_MS=30000
AI_MAX_RETRIES=2
GROQ_ENABLED=true
GROQ_API_KEY=<secret>
GROQ_MODEL_TEXT=openai/gpt-oss-120b
GROQ_MODEL_FAST=openai/gpt-oss-20b
GROQ_MODEL_VISION=qwen/qwen3.8-27b
OPENROUTER_ENABLED=true
OPENROUTER_API_KEY=<secret>
OPENROUTER_MODEL_TEXT=dots-studio/dots-3-note-preview:free
OPENROUTER_MODEL_FAST=dots-studio/dots-3-note-preview:free
OPENROUTER_MODEL_VISION=dots-studio/dots-3-note-preview:free
GEMINI_ENABLED=false
GEMINI_UNDER18_USE_AUTHORIZED=false
```

Optional: `AI_QUEUE_NAMESPACE` (defaults to empty in production, `dev` elsewhere — local and
production share Redis), `AI_WORKERS_EMBEDDED`, `AI_GENERATION_FAST_FALLBACK`,
`AI_FEATURE_PROVIDER_<FEATURE>`, `GROQ_LIMIT_*`, `OPENROUTER_LIMIT_*`.

New (11-17), all optional with safe defaults:

```
GROQ_ZDR_CONFIRMED=false          # set true only after switching ZDR on in the Groq console
GROQ_LIMIT_TPD=180000             # tokens/day ceiling (Free plan: 200,000)
GROQ_FREE_PLAN_MAX_RPD=1000       # above this in Groq's headers = paid plan → blocked
GROQ_FREE_PLAN_MAX_TPM=8000
PARENT_SUMMARIES_ENABLED=false    # keep false until access + source data are verified
AI_PERSISTENT_JOBS=true           # false = document imports stay in-process
AI_ENQUEUE_TIMEOUT_MS=5000        # a request never waits longer than this to enqueue
AI_JOBS_PER_USER=3                # unfinished timetable jobs per user
AI_JOB_STALE_MS=120000            # recovery: how long before an unfinished job is checked
AI_JOB_RECOVERY_MS=300000         # recovery sweep interval
AI_JOB_RETENTION_HOURS=72         # finished aijobs records expire after
AI_TIMETABLE_CONCURRENCY=2
AI_DOCUMENT_IMPORT_CONCURRENCY=2
```

`AI_JOB_STAGING=disk` is for single-machine tests only and is refused in production.

Use production keys created for production; the development keys live in a local `.env`.

## Deploy order

1. central-be (backend first).
2. **`npm run ai:indexes` then `npm run ai:indexes -- --apply`** against each database that serves
   AI (needs approval for production). Correction (11-17): Mongoose does NOT build these on the
   existing realm — it connects with `autoIndex: false` — so before this step the AI collections
   had no unique indexes (idempotency unenforced under a race) and no TTL (records never expire),
   and the metering lock had no unique index (load test: 9 of 10 concurrent requests passed a limit
   of 5). The script builds only the new AI collections' indexes plus exactly one index each on
   `usagerecords` and `usagelocks`, never a TTL over documents older than its expiry; dry run first.
   New optional fields only on existing collections (`attempts.answers[].aiGrading`,
   `doubts.messages[].aiAssisted`, `orgpolicies.ai`, `guardianlinks.summaryOptOut`,
   `importbatches.queueJobId|stagedInput`). No data migration.
3. `npm run ai:verify` against production env (~25 tiny requests; Gemini is catalog-only).
4. client-platform-web, then abhigyan-gurukul-app and client-platform-app builds.

Rollback: redeploy the previous backend. New fields are ignored by old code; queued AI jobs
in the new queues simply wait. `ENABLE_PPT_FEATURES` is unchanged (still off locally).

## Checks

- `npm run ai:verify` — live: catalogs, prices, account limits, text/JSON/vision per model.
- `npm run safety:ai-reliability` — offline, deterministic (fake providers), 115 checks.
- `npm run safety:automation-runner` — the real EPUB runner against a fake backend and model.
- `npm run safety:document-search` — BM25 ranking; `-- --uri <test db>` adds the store checks.
- `npm run ai:indexes` — what the AI collections are missing (dry run).
- `npx ts-node scripts/audit-parent-links.ts --uri …` — read-only parent↔ward audit.
- Admin: `GET /api/ai-admin/health`, `POST /api/ai-admin/health/check`; daily check 06:10 IST.
