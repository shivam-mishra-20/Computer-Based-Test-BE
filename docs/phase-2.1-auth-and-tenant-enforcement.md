# Phase 2.1 — SaaS session handling (F1) and fail-closed tenant context (F2)

Branch `fix/phase-2.1-auth-tenant-enforcement`, 2026-12-08. Applies to the **SaaS
runtime only** (`SERVICE_REALM=platform`, served at `/platform-api/*`). `/api`
(Abhigyan Gurukul) behaves exactly as before.

## F1 — sessions on the SaaS runtime

| | Before | After |
| --- | --- | --- |
| Sign-in with `session: 'refresh'` | 15-min `tenant` token + 30-day refresh | Same, plus `iss: central-be/platform` on both |
| Sign-in without it (login, register, learner register) | 30-day token, **no audience** | **426 `CLIENT_UPDATE_REQUIRED`**, decided before an account is created |
| Change password | 30-day audience-less token | Fresh refreshable pair (`token`, `refreshToken`, `expiresIn`) |
| Audience-less token presented | Accepted (unless `PLATFORM_LEGACY_TOKEN_NOT_BEFORE` ended it) | **401 `SESSION_REISSUE_REQUIRED`** |
| Token with a foreign issuer, or no expiry | Accepted | **401 `TOKEN_INVALID`** |
| Signature algorithm | Any HMAC variant the key fits | **HS256 only** |
| Socket handshake, optional sign-in, welcome-tutorial route | Old rules | Same policy as every route |
| Console (platform staff) tokens | No issuer | `iss: central-be/console`, checked when present |

Code: `core/auth/sessionGrant.ts` (the single "what session does this sign-in
get" decision), `core/auth/platformSessionPolicy.ts` (`platformSessionRefusal`,
`TOKEN_ISSUERS`, default of `platformRequiresRefresh`), `core/auth/tokens.ts`
(`verifyJwt`, issuers on minting), and the verification sites in
`middlewares/authMiddleware.ts`, `services/SocketService.ts`,
`middlewares/tenantContext.ts`, `routes/api/passwordResetRoutes.ts`.

### Breaking changes

- **Organization APKs built 2026-09-21 → 2026-10-14** do not ask for a refreshable
  session. They now get 426 "Please update the app to sign in." Current builds of
  client-platform-app and client-platform-web already ask and are unaffected.
- **Sessions issued before this deploy without an audience** (those APKs' 30-day
  tokens) end with 401 `SESSION_REISSUE_REQUIRED`; users sign in again.
- **Change password** on the SaaS runtime now returns `refreshToken` and
  `expiresIn` beside `token`. A client that keeps only `token` is asked to sign in
  again when it expires (15 minutes).
- Refresh tokens issued before the deploy carry no issuer; they are still accepted
  and rotate into issuer-stamped ones, so no refreshing client is logged out.

### Operator settings

| Variable | Effect |
| --- | --- |
| `PLATFORM_REQUIRE_REFRESH` | Unset or anything but `false`: refreshable sessions only (default). `false`: transition mode — a non-refreshing client gets a single `tenant` token with the platform issuer, capped by `PLATFORM_NONREFRESH_TOKEN_TTL` (default 30 days), and audience-less tokens are honoured again unless `PLATFORM_LEGACY_TOKEN_NOT_BEFORE` ends them. Use only while old APKs are being replaced. |

## F2 — a missing tenant context fails closed

`shouldThrowOnMissingContext()` (`core/tenancy/config.ts`) now returns true on the
SaaS runtime (platform realm, claim mode) under `warn` as well as `enforce`. A
tenant-scoped query with no organization and no named bypass throws
`TenantContextMissing` instead of running across institutes. Read **scope** is
unchanged (`warn` keeps legacy-inclusive reads for the legacy data owner), so this
needs no production backfill.

| Realm | `warn` before | `warn` after |
| --- | --- | --- |
| SaaS runtime | logged, query ran unscoped | **refused** |
| `/api` (Abhigyan) | logged, query ran unscoped | logged, query runs — unchanged |

`TENANT_ENFORCEMENT=off` remains the documented emergency switch.

### Legitimate system-wide operations and their contexts

Found by running every sign-in, refresh, logout, password, registration, public,
console, scheduled-job and socket flow on the pre-change code in `warn` and
collecting every `[tenancy:warn] unscoped` line. Only one family ran without a
named context:

| Operation | Context now |
| --- | --- |
| `GET /api/public/home`, `/subjects`, `/subject-content`, `/search`, `/tests`, `/tests/filters`, `/tests/:id`, `/series`, `/series/:id` with no institute | Allowlisted by name in `core/tenancy/publicRoutes.ts` (`public:discovery`, `public-global`). Each handler applies its published/public floor first; with an institute on the request it stays scoped |

Already explicit, and verified to keep working: sign-in and registration
(allowlist), principal lookup (`auth:principal`), refresh (`auth:refresh`),
registration and payments (`registration:*`, `registration-payment:*`), console
operations (per-organization `runWithTenant` or named bypasses, audited in
`PlatformAudit`), scheduled jobs (`forEachOrg` per organization, or global models),
sockets (`socket:principal`), boot-time admin seeding
(`bootstrap:seed-default-admin`).

## Verification

```bash
npm run safety:phase21       # 59 checks: F1 + F2 regressions, no database
npm run safety:ops-hardening # 79 checks (session-policy default updated)
npm run safety:tenancy       # 65 checks (allowlist count 40 → 49)
```

Live two-institute and Abhigyan compatibility runs (isolated local MongoDB, no
production contact) are recorded in the Phase 2.1 report.

## Rollback

- F1: set `PLATFORM_REQUIRE_REFRESH=false` (transition mode), or revert the branch.
- F2: set `TENANT_ENFORCEMENT=off` (disables all tenancy — emergency only), or
  revert the branch.

## Known remaining risk

Refresh tokens are stateless: after rotation the previous refresh token remains
valid until it expires (30 days) or the account's token version is bumped (sign
out everywhere, password change or reset). Single-use refresh tokens need a
server-side session store — an architectural addition outside F1, not made here.
