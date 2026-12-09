/**
 * The allowlist of routes permitted to run without a tenant context.
 *
 * ── Why an allowlist and not a flag on each route ───────────────────────────
 * A bypass scattered across ten route files is a bypass nobody can audit. This
 * file is the single answer to "what can run unscoped, and who decided that".
 * Every entry carries a reason string that reaches the logs, and the list is
 * asserted by a test, so adding one is a visible, reviewable act rather than a
 * one-line edit buried in a feature branch.
 *
 * ── When these apply ────────────────────────────────────────────────────────
 * ONLY in `claim` mode, and ONLY when no organization could be resolved. In
 * `pinned` mode (api-legacy) a context always exists, so these routes run
 * scoped to Org 001 — which is both correct and stricter. The bypass exists
 * for the genuine pre-authentication case: resolving which organization an
 * email belongs to necessarily happens before there is a context to resolve it
 * in.
 *
 * ── Classification ──────────────────────────────────────────────────────────
 *   pre-auth        Runs before a token exists. Must resolve an org itself.
 *   public-global   Genuinely public data, no tenant dimension.
 *   platform-global Platform operations, authenticated inside the handler.
 *   diagnostic      Health/liveness. Touches no tenant data.
 */

export type BypassClassification =
  | 'pre-auth'
  | 'public-global'
  | 'platform-global'
  | 'diagnostic';

export interface PublicRouteEntry {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | '*';
  /** Express-style path with `:params`. Matched against the full request path. */
  path: string;
  classification: BypassClassification;
  /** Reaches the logs via withoutTenantScope. Keep it stable and greppable. */
  reason: string;
  /** Why this is safe to run unscoped. Reviewed, not assumed. */
  justification: string;
  /**
   * The handler reads or writes TENANT data (an organization's tests, batches,
   * subjects…). Unscoped, on a multi-tenant (claim-mode) server, that is every
   * organization's data at once — so there, with no organization resolved from
   * the request (X-Org-Id or Host), it is refused (400 ORG_REQUIRED) instead of
   * bypassed. A single-organization deployment is unaffected.
   */
  tenantData?: true;
}

export const PUBLIC_ROUTE_ALLOWLIST: PublicRouteEntry[] = [
  // ── Pre-authentication ───────────────────────────────────────────────────
  {
    method: 'POST',
    path: '/api/auth/login',
    classification: 'pre-auth',
    reason: 'auth:login-resolve-org',
    justification:
      'Credentials must be checked before an organization is known. The handler ' +
      'resolves the org from the matched account and issues a token carrying it.',
  },
  {
    method: 'POST',
    path: '/api/auth/register',
    classification: 'pre-auth',
    reason: 'auth:register',
    justification: 'Account creation precedes any session; the org comes from the invite or host.',
  },
  {
    method: 'GET',
    path: '/api/auth/registration-policy',
    classification: 'pre-auth',
    reason: 'auth:registration-policy',
    justification:
      'Tells an app whether its register screen should show a form. Reached with no ' +
      'organization only when the routing hint names none, and then answers "unknown ' +
      'application" without reading any tenant data.',
  },
  {
    method: 'POST',
    path: '/api/auth/public-register',
    classification: 'pre-auth',
    // Validates the chosen batch against the institute's batches and names them
    // in its error — that institute's, so it must know which one.
    tenantData: true,
    reason: 'auth:public-register',
    justification: 'Institute self-registration, pending admin approval. No session yet.',
  },
  {
    method: 'POST',
    path: '/api/auth/public-register-teacher',
    classification: 'pre-auth',
    reason: 'auth:public-register-teacher',
    justification:
      'Staff application form, submitted by someone with no account. Creates a ' +
      'pending record for admin review; grants no access on its own.',
  },
  {
    method: 'POST',
    path: '/api/auth/learner-register',
    classification: 'pre-auth',
    reason: 'auth:learner-register',
    justification:
      'Public learner signup. Belongs to the platform-owned public organization, ' +
      'which the handler assigns; there is no session at this point.',
  },
  {
    method: 'POST',
    path: '/api/auth/forgot-password',
    classification: 'pre-auth',
    reason: 'auth:forgot-password',
    justification: 'Reached by someone who cannot log in, so by definition has no context.',
  },
  {
    method: 'POST',
    path: '/api/auth/reset-password',
    classification: 'pre-auth',
    reason: 'auth:reset-password',
    justification: 'Authorised by a single-use emailed token, not by a session.',
  },
  {
    method: 'POST',
    path: '/api/auth/reset-password-link',
    classification: 'pre-auth',
    reason: 'auth:reset-password-link',
    justification:
      'Authorised by a one-time 32-byte link token (stored only as its hash) that names ' +
      'exactly one account; reached by someone who cannot sign in.',
  },
  {
    method: 'POST',
    path: '/api/auth/accept-invite',
    classification: 'pre-auth',
    reason: 'auth:accept-invite',
    justification:
      'An invited person setting their first password. Authorised by the one-time invite ' +
      'token, which names exactly one account; there is no session yet by definition.',
  },
  {
    method: 'POST',
    path: '/api/auth/refresh',
    classification: 'pre-auth',
    reason: 'auth:refresh',
    justification:
      'Exchanges a refresh token for an access token. The refresh token is the credential ' +
      '(audience "refresh", checked against the user\'s tokenVersion); the handler reads ' +
      'only that one account and its organization\'s state.',
  },
  {
    method: 'GET',
    path: '/api/auth/public-student-batch-config',
    classification: 'pre-auth',
    tenantData: true,
    reason: 'auth:public-batch-config',
    justification:
      'Populates the registration form before an account exists. Returns configuration, ' +
      'never student data. NOTE: becomes per-org config in P4 and should leave this list then.',
  },

  // ── Public / guest flows ─────────────────────────────────────────────────
  {
    method: 'GET',
    path: '/api/class-requests/options',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:class-request-options',
    justification: 'Dropdown options for the guest enquiry form. No tenant data.',
  },
  {
    method: 'GET',
    path: '/api/scholarship/tests',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:scholarship-browse',
    justification:
      'Scholarship tests are deliberately open to prospective students with no account. ' +
      'Private (link-only) papers are omitted unless the caller is staff (optional auth).',
  },
  {
    method: 'GET',
    path: '/api/scholarship/tests/:testId',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:scholarship-browse',
    justification:
      'Single scholarship test detail, same open-by-design audience as the list. ' +
      'Returns question metadata only; answers are never included. A private paper is 404 unless the caller is staff.',
  },
  {
    method: 'POST',
    path: '/api/scholarship/attempts',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:scholarship-attempt',
    justification:
      'Guest sits a scholarship test. Subsequent calls are authorised by the ' +
      'per-attempt key header, not by a session.',
  },
  {
    method: 'GET',
    path: '/api/scholarship/attempts/:attemptId',
    classification: 'public-global',
    reason: 'public:scholarship-attempt',
    justification: 'Guarded by X-Scholarship-Attempt-Key rather than by a session.',
  },
  {
    method: 'POST',
    path: '/api/scholarship/attempts/:attemptId/answer',
    classification: 'public-global',
    reason: 'public:scholarship-attempt',
    justification:
      'Answer submission for an in-progress guest attempt. Authorised by the ' +
      'per-attempt key header, which scopes it to one attempt the caller created.',
  },
  {
    method: 'POST',
    path: '/api/scholarship/attempts/:attemptId/submit',
    classification: 'public-global',
    reason: 'public:scholarship-attempt',
    justification:
      'Answer submission for an in-progress guest attempt. Authorised by the ' +
      'per-attempt key header, which scopes it to one attempt the caller created.',
  },
  {
    method: 'GET',
    path: '/api/scholarship/public/results/:token',
    classification: 'public-global',
    reason: 'public:scholarship-result',
    justification: 'Result link shared with the candidate; the token is the authorisation.',
  },

  // AGTS (Abhigyan Gurukul Test Series) — the scholarship flow above, renamed
  // and hardened. Same audience: a prospective family with no account.
  {
    method: 'GET',
    path: '/api/agts/tests',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:agts-browse',
    justification: 'Active AGTS test names, classes, subjects and durations for the public landing page. No candidate data.',
  },
  {
    method: 'GET',
    path: '/api/agts/tests/:ref',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:agts-browse',
    justification: 'One AGTS test resolved from a share link. Metadata only; never questions or answers.',
  },
  {
    method: 'POST',
    path: '/api/agts/register',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:agts-register',
    justification:
      'A family registers with consent and starts a test. Rate limited per network and per phone; ' +
      'every stored field is validated and allow-listed server-side.',
  },
  {
    method: 'GET',
    path: '/api/agts/attempts/:attemptId',
    classification: 'public-global',
    reason: 'public:agts-attempt',
    justification: 'The paper for an in-progress attempt. Authorised by the per-attempt key header; no answer key is returned.',
  },
  {
    method: 'POST',
    path: '/api/agts/attempts/:attemptId/answer',
    classification: 'public-global',
    reason: 'public:agts-attempt',
    justification: 'Saves one answer to the attempt the per-attempt key names. The server enforces the deadline.',
  },
  {
    method: 'POST',
    path: '/api/agts/attempts/:attemptId/submit',
    classification: 'public-global',
    reason: 'public:agts-attempt',
    justification: 'Closes the attempt the per-attempt key names. Scoring is computed server-side from the answer key.',
  },
  {
    method: 'GET',
    path: '/api/agts/attempts/:attemptId/result',
    classification: 'public-global',
    reason: 'public:agts-result',
    justification: 'The candidate\'s own performance report, authorised by the per-attempt key. No contact details are returned.',
  },
  {
    method: 'POST',
    path: '/api/agts/attempts/:attemptId/guidance',
    classification: 'public-global',
    reason: 'public:agts-guidance',
    justification: 'The candidate asks for academic guidance from their result. Authorised by the per-attempt key; rate limited.',
  },
  {
    method: 'GET',
    path: '/api/agts/shared/:token',
    classification: 'public-global',
    reason: 'public:agts-result',
    justification: 'A result link an admin chose to share; the 160-bit token is the authorisation. No contact details are returned.',
  },

  // Admissions — the same audience as AGTS: a family with no account.
  {
    method: 'GET',
    path: '/api/admissions/seats',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:admissions-seats',
    justification: 'Seats left per class for the admissions page: capacities and counts only, no family data.',
  },
  {
    method: 'POST',
    path: '/api/admissions/enquiry',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:admissions-enquiry',
    justification:
      'A family sends an admission enquiry with consent. Rate limited; every stored field is validated and ' +
      'allow-listed server-side, and the answer never reveals whether the phone number was already known.',
  },
  {
    method: 'GET',
    path: '/api/admissions/application/:token',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:admissions-application',
    justification:
      "The family's own application, and the demo-class dates they can pick on it (dates only). Authorised by the 192-bit personal link token, stored only as its hash.",
  },
  {
    method: 'POST',
    path: '/api/admissions/application/:token',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:admissions-application',
    justification: 'Submits the application the personal link token names. Validated and allow-listed; rate limited.',
  },
  {
    method: 'POST',
    path: '/api/admissions/application/:token/documents',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:admissions-application',
    justification: 'Uploads one document to the application the link token names. Stored privately; 5 MB, PDF or image only.',
  },
  {
    method: 'DELETE',
    path: '/api/admissions/application/:token/documents/:documentId',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:admissions-application',
    justification: 'Removes a document from the application the link token names, before a decision is made.',
  },
  {
    method: 'GET',
    path: '/api/admissions/registration/:registrationId',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:admissions-registration',
    justification:
      'Fee-page lookup by registration ID. Returns the student name, class and status only — no phone, date of ' +
      'birth or address. Rate limited so IDs cannot be walked.',
  },
  {
    method: 'GET',
    path: '/api/admissions/test-dates',
    classification: 'public-global',
    tenantData: true,
    reason: 'public:admissions-test-dates',
    justification:
      'The admission test dates a family can pick on the enquiry form, computed from the weekly calendar an admin ' +
      'sets. Dates, the test name and time only — never bookings or family data. Cached for a minute.',
  },

  // ── Public learning library (Phase 2.1, F2) ──────────────────────────────
  // Guests and public learners browse with no institute. These reads used to
  // run on "no context means unfiltered", which the SaaS runtime now refuses
  // (shouldThrowOnMissingContext). They are given the context they need, by
  // name. With an organization on the request (X-Org-Id, Host, or a signed-in
  // institute user) none of this applies: the request stays scoped to it.
  ...(['/api/public/home', '/api/public/subjects', '/api/public/subject-content', '/api/public/search'] as const).map(
    (path): PublicRouteEntry => ({
      method: 'GET',
      path,
      classification: 'public-global',
      reason: 'public:discovery',
      justification:
        'The public learning library. Every handler applies applyPublicVisibilityFloor first, so a guest ' +
        'reaches only StudyResources with status "published" AND isPublic: true — content an institute ' +
        'chose to publish to the platform-wide library. No other collection is read.',
    }),
  ),
  ...(['/api/public/tests', '/api/public/tests/filters', '/api/public/tests/:id', '/api/public/series', '/api/public/series/:id'] as const).map(
    (path): PublicRouteEntry => ({
      method: 'GET',
      path,
      classification: 'public-global',
      reason: 'public:discovery',
      justification:
        'Public assessments. Every handler applies applyPublishedFloor first, so a guest reaches only ' +
        'PublicTests and PublicTestSeries with status "published". Starting or submitting an attempt ' +
        'requires a signed-in account and is not covered here.',
    }),
  ),

  // ── Diagnostics ──────────────────────────────────────────────────────────
  {
    method: 'GET',
    path: '/api/health',
    classification: 'diagnostic',
    reason: 'diagnostic:health',
    justification: 'Liveness probe. Touches no tenant data.',
  },
  {
    method: 'GET',
    path: '/api/tests/health',
    classification: 'diagnostic',
    reason: 'diagnostic:health',
    justification:
      'Liveness probe used by the platform host and uptime monitoring. Returns ' +
      'process status only and reads no collection.',
  },
  {
    method: 'GET',
    path: '/api/metrics/health',
    classification: 'diagnostic',
    reason: 'diagnostic:health',
    justification:
      'Liveness probe used by the platform host and uptime monitoring. Returns ' +
      'process status only and reads no collection.',
  },
];

/**
 * Deliberately NOT allowlisted, and why. Kept beside the list so the reasoning
 * survives, and so nobody "fixes" a 403 by adding one of these without reading
 * this note.
 *
 *   GET  /api/auth/login            405 stub, touches no database.
 *   GET  /api/auth/register         405 stub, touches no database.
 *   GET  /api/automation/logs       Authenticates INSIDE the handler by verifying a
 *                                   JWT from a query parameter (EventSource cannot
 *                                   set headers). Not unguarded — the contract
 *                                   snapshot mislabels it because it only reads
 *                                   middleware.
 *   POST /api/auth/welcome-tutorial/complete
 *                                   Same pattern: verifies a JWT inline. Once
 *                                   claim-mode tokens carry orgId, the middleware
 *                                   establishes the context from that token, so no
 *                                   bypass is needed.
 *   POST /api/webhooks/attendance   NOT allowlisted on purpose. It is currently
 *                                   unauthenticated (its signature check is
 *                                   commented out) and it WRITES. Allowlisting it
 *                                   would bless that. It needs a real signature
 *                                   check and an org resolved from the payload —
 *                                   tracked as a security finding, not papered over
 *                                   here.
 *   GET  /api/org/branding          Unauthenticated by design — a login page has to
 *                                   be painted before the credential that would
 *                                   reveal the branding is submitted. Allowlisting
 *                                   it would BREAK it: an allowlisted route runs
 *                                   inside `withoutTenantScope`, `currentOrgId()`
 *                                   returns null, and the endpoint would answer
 *                                   `organization: null` for every request. It
 *                                   needs the context the middleware resolves from
 *                                   the Host or `X-Org-Id`, which is exactly what
 *                                   NOT allowlisting it provides. Returns name,
 *                                   slug, status, branding and locale only —
 *                                   nothing an institute's own login page does not
 *                                   already show the world.
 */
export const DELIBERATELY_NOT_ALLOWLISTED = [
  'GET /api/auth/login',
  'GET /api/auth/register',
  'GET /api/automation/logs',
  'POST /api/auth/welcome-tutorial/complete',
  'POST /api/webhooks/attendance',
  'GET /api/org/branding',
] as const;

/** Compile `/api/x/:id` into a matcher. Params match a single path segment. */
function toPattern(path: string): RegExp {
  const source = path
    .split('/')
    .map((segment) => (segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${source}/?$`);
}

const COMPILED = PUBLIC_ROUTE_ALLOWLIST.map((entry) => ({
  entry,
  pattern: toPattern(entry.path),
}));

/** The allowlist entry for a request, or null when it is not allowlisted. */
export function findPublicRoute(method: string, path: string): PublicRouteEntry | null {
  const upper = method.toUpperCase();
  const clean = path.split('?')[0];
  for (const { entry, pattern } of COMPILED) {
    if (entry.method !== '*' && entry.method !== upper) continue;
    if (pattern.test(clean)) return entry;
  }
  return null;
}
