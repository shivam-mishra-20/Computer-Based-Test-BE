/**
 * Phase 2.1 regression tests — F1 (SaaS session handling) and F2 (fail closed
 * on a missing tenant context). No database, no network, no Redis.
 *
 *   npm run safety:phase21
 *
 * F1  The SaaS runtime (SERVICE_REALM=platform) issues only refreshable,
 *     audience-tagged, issuer-stamped sessions, refuses a sign-in that does not
 *     ask for one (426) unless explicitly allowed, and refuses an audience-less
 *     session token. /api (Abhigyan Gurukul) is byte-identical to before.
 * F2  On the SaaS runtime a tenant-scoped query with no context is refused even
 *     under TENANT_ENFORCEMENT=warn; the existing system still only logs; named
 *     bypasses and explicit contexts still work; the public library routes are
 *     allowlisted by name.
 */
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any --
   modules are required AFTER the environment for each case is set, and the
   checks read untyped JWT claims. */
import jwt from 'jsonwebtoken';
import mongoose, { Schema } from 'mongoose';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}
const SECRET = 'phase21-test-secret-phase21-test-secret';
const claimsOf = (t: string) => jwt.decode(t) as Record<string, any>;
const lifeSeconds = (t: string) => {
  const c = claimsOf(t);
  return Number(c.exp) - Number(c.iat);
};
const DAY = 86400;
function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}
async function withEnvAsync<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}
const PLATFORM = { SERVICE_REALM: 'platform', TENANT_MODE: 'claim', JWT_SECRET: SECRET };
const EXISTING = { SERVICE_REALM: '', TENANT_MODE: 'claim', JWT_SECRET: SECRET };

async function main() {
  process.env.JWT_SECRET = SECRET;
  /* eslint-disable @typescript-eslint/no-var-requires */
  const tokens = require('../../src/core/auth/tokens');
  const policy = require('../../src/core/auth/platformSessionPolicy');
  const grant = require('../../src/core/auth/sessionGrant');
  const config = require('../../src/core/tenancy/config');
  const tenancy = require('../../src/core/tenancy');
  const { PUBLIC_ROUTE_ALLOWLIST, findPublicRoute } = require('../../src/core/tenancy/publicRoutes');
  /* eslint-enable @typescript-eslint/no-var-requires */
  const { TOKEN_ISSUERS } = policy;
  const base = { id: '64b000000000000000000001', role: 'student', orgId: '64b0000000000000000000aa', tokenVersion: 3 };

  /* ══ F1 — minting ══════════════════════════════════════════════════════ */
  console.log('\nF1 — tokens the SaaS runtime mints');
  withEnv(PLATFORM, () => {
    const pair = tokens.signSessionPair(base);
    const a = claimsOf(pair.token);
    const r = claimsOf(pair.refreshToken);
    check('pair: access token is aud "tenant" with the platform issuer', a.aud === 'tenant' && a.iss === TOKEN_ISSUERS.tenant);
    check('pair: access token lives 15 minutes', lifeSeconds(pair.token) === 15 * 60 && pair.expiresIn === 900);
    check('pair: access token carries orgId and token version', a.orgId === base.orgId && a.tv === 3);
    check('pair: refresh token is aud "refresh" with the platform issuer, 30 days', r.aud === 'refresh' && r.iss === TOKEN_ISSUERS.tenant && lifeSeconds(pair.refreshToken) === 30 * DAY);
    const single = claimsOf(tokens.signSessionToken(base));
    check('single token on the platform is never audience-less (aud "tenant", platform issuer)', single.aud === 'tenant' && single.iss === TOKEN_ISSUERS.tenant);
    check('single token on the platform is capped (≤ 30 days by default)', Number(single.exp) - Number(single.iat) <= 30 * DAY);
    const staff = claimsOf(tokens.signPlatformToken({ id: base.id, role: 'owner' }));
    check('platform-staff token carries the console issuer', staff.aud === 'platform' && staff.iss === TOKEN_ISSUERS.console);
  });

  console.log('\nF1 — /api (Abhigyan Gurukul) tokens are unchanged');
  withEnv(EXISTING, () => {
    const student = claimsOf(tokens.signSessionToken({ ...base, orgId: null }));
    check('legacy student token: no aud, no iss', student.aud === undefined && student.iss === undefined);
    check('legacy student token: 3650 days', Number(student.exp) - Number(student.iat) === 3650 * DAY);
    const admin = claimsOf(tokens.signSessionToken({ ...base, role: 'admin', orgId: null }));
    check('legacy admin token: 30 days, no aud, no iss', Number(admin.exp) - Number(admin.iat) === 30 * DAY && admin.aud === undefined && admin.iss === undefined);
    const pair = tokens.signSessionPair({ ...base, orgId: null });
    check('legacy refresh pair carries no issuer', claimsOf(pair.token).iss === undefined && claimsOf(pair.refreshToken).iss === undefined);
    const g = grant.grantSession({ ...base, orgId: null }, { wantsRefresh: false });
    check('legacy sign-in without refresh still gets the single legacy token', g.kind === 'single' && claimsOf(g.token).aud === undefined);
    check('sessionRefusalFor never refuses on /api', grant.sessionRefusalFor({}) === null);
  });

  /* ══ F1 — granting ═════════════════════════════════════════════════════ */
  console.log('\nF1 — what a SaaS sign-in is granted');
  withEnv({ ...PLATFORM, PLATFORM_REQUIRE_REFRESH: undefined }, () => {
    check('requires refresh by default (unset)', policy.platformRequiresRefresh() === true);
    const g = grant.grantSession(base, { wantsRefresh: false });
    check('no refresh asked → refused 426 CLIENT_UPDATE_REQUIRED', g.kind === 'refused' && g.status === 426 && g.code === 'CLIENT_UPDATE_REQUIRED');
    const p = grant.grantSession(base, { wantsRefresh: true });
    check('refresh asked → a pair', p.kind === 'pair' && claimsOf(p.session.token).aud === 'tenant');
    check('sessionRefusalFor({}) refuses before any work', grant.sessionRefusalFor({})?.status === 426);
    check('sessionRefusalFor({session:"refresh"}) allows', grant.sessionRefusalFor({ session: 'refresh' }) === null);
  });
  withEnv({ ...PLATFORM, PLATFORM_REQUIRE_REFRESH: 'false' }, () => {
    const g = grant.grantSession(base, { wantsRefresh: false });
    check('transition mode (explicit false): single token, but aud "tenant" with issuer', g.kind === 'single' && claimsOf(g.token).aud === 'tenant' && claimsOf(g.token).iss === TOKEN_ISSUERS.tenant);
  });
  check('PLATFORM_REQUIRE_REFRESH: only "false" disables it', policy.platformRequiresRefresh({ PLATFORM_REQUIRE_REFRESH: 'no' }) && policy.platformRequiresRefresh({ PLATFORM_REQUIRE_REFRESH: '' }) && !policy.platformRequiresRefresh({ PLATFORM_REQUIRE_REFRESH: ' FALSE ' }));

  /* ══ F1 — accepting ════════════════════════════════════════════════════ */
  console.log('\nF1 — which session tokens the SaaS runtime accepts');
  const now = Math.floor(Date.now() / 1000);
  const refusal = policy.platformSessionRefusal;
  check('audience-less token (pre-2.1 shape) → SESSION_REISSUE_REQUIRED', refusal({ iat: now, exp: now + 30 * DAY }, {})?.code === 'SESSION_REISSUE_REQUIRED');
  check('aud "legacy" → SESSION_REISSUE_REQUIRED', refusal({ aud: 'legacy', iat: now, exp: now + DAY }, {})?.code === 'SESSION_REISSUE_REQUIRED');
  check('aud "tenant" with platform issuer → accepted', refusal({ aud: 'tenant', iss: TOKEN_ISSUERS.tenant, iat: now, exp: now + 900 }, {}) === null);
  check('aud "tenant" without issuer (minted before 2.1) → accepted', refusal({ aud: 'tenant', iat: now, exp: now + 900 }, {}) === null);
  check('foreign issuer → refused', refusal({ aud: 'tenant', iss: 'someone-else', iat: now, exp: now + 900 }, {})?.code === 'TOKEN_INVALID');
  check('console issuer on an institute route → refused', refusal({ aud: 'tenant', iss: TOKEN_ISSUERS.console, iat: now, exp: now + 900 }, {})?.code === 'TOKEN_INVALID');
  check('no expiry → refused', refusal({ aud: 'tenant', iat: now }, {})?.code === 'TOKEN_INVALID');
  const transition = { PLATFORM_REQUIRE_REFRESH: 'false' } as NodeJS.ProcessEnv;
  check('transition mode: recent audience-less token honoured', refusal({ iat: now, exp: now + 30 * DAY }, transition) === null);
  check('transition mode: old long-lived token before NOT_BEFORE refused', refusal({ iat: now - 60 * DAY, exp: now + 3000 * DAY }, { ...transition, PLATFORM_LEGACY_TOKEN_NOT_BEFORE: new Date((now - DAY) * 1000).toISOString() })?.code === 'SESSION_REISSUE_REQUIRED');

  console.log('\nF1 — signature and expiry');
  withEnv(PLATFORM, () => {
    const good = tokens.signSessionPair(base).token;
    check('verifyJwt accepts an HS256 token', !!tokens.verifyJwt(good).id);
    const hs512 = jwt.sign({ id: base.id, aud: 'tenant' }, SECRET, { algorithm: 'HS512', expiresIn: '5m' });
    let rejected512 = false;
    try { tokens.verifyJwt(hs512); } catch { rejected512 = true; }
    check('verifyJwt refuses another algorithm (HS512) with the same secret', rejected512);
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ id: base.id, aud: 'tenant', exp: now + 600 })).toString('base64url')}.`;
    let rejectedNone = false;
    try { tokens.verifyJwt(none); } catch { rejectedNone = true; }
    check('verifyJwt refuses an unsigned ("none") token', rejectedNone);
    const expired = jwt.sign({ id: base.id, aud: 'tenant', iat: now - 3600, exp: now - 60 }, SECRET);
    let expiredName = '';
    try { tokens.verifyJwt(expired); } catch (e) { expiredName = (e as Error).name; }
    check('verifyJwt refuses an expired token (TokenExpiredError)', expiredName === 'TokenExpiredError');
    let tampered = false;
    const [h, , s] = good.split('.');
    const forged = [h, Buffer.from(JSON.stringify({ ...claimsOf(good), orgId: '64b0000000000000000000bb' })).toString('base64url'), s].join('.');
    try { tokens.verifyJwt(forged); } catch { tampered = true; }
    check('verifyJwt refuses a token whose orgId was edited', tampered);
    const foreignRefresh = jwt.sign({ id: base.id, aud: 'refresh', iss: 'elsewhere' }, SECRET, { expiresIn: '1d' });
    let refusedRefresh = false;
    try { tokens.verifyRefreshToken(foreignRefresh); } catch { refusedRefresh = true; }
    check('refresh token with a foreign issuer refused', refusedRefresh);
    const preRefresh = jwt.sign({ id: base.id, aud: 'refresh', tv: 3 }, SECRET, { expiresIn: '1d' });
    check('refresh token minted before 2.1 (no issuer) still rotates', tokens.verifyRefreshToken(preRefresh).id === base.id);
    const staffWrongIss = jwt.sign({ id: base.id, role: 'owner', aud: 'platform', iss: TOKEN_ISSUERS.tenant }, SECRET, { expiresIn: '5m' });
    let refusedStaff = false;
    try { tokens.verifyToken(staffWrongIss, 'platform'); } catch { refusedStaff = true; }
    check('platform-staff token with the tenant issuer refused', refusedStaff);
  });

  /* ══ F2 — failing closed ═══════════════════════════════════════════════ */
  console.log('\nF2 — missing tenant context');
  check('fails closed: platform realm + claim mode', config.missingContextFailsClosed({ SERVICE_REALM: 'platform', TENANT_MODE: 'claim' }) === true);
  check('does not: existing realm (Abhigyan /api), claim left in env', config.missingContextFailsClosed({ SERVICE_REALM: '', TENANT_MODE: 'claim' }) === false);
  check('does not: platform realm pinned', config.missingContextFailsClosed({ SERVICE_REALM: 'platform', TENANT_MODE: 'pinned' }) === false);
  check('does not: nothing configured', config.missingContextFailsClosed({}) === false);
  const throws = (env: Record<string, string | undefined>) => withEnv(env, () => config.shouldThrowOnMissingContext());
  check('platform + warn → throws', throws({ ...PLATFORM, TENANT_ENFORCEMENT: 'warn' }) === true);
  check('platform + unset enforcement (defaults to warn) → throws', throws({ ...PLATFORM, TENANT_ENFORCEMENT: undefined }) === true);
  check('platform + off (emergency switch) → does not throw', throws({ ...PLATFORM, TENANT_ENFORCEMENT: 'off' }) === false);
  check('existing realm + warn → logs only, as before', throws({ ...EXISTING, TENANT_ENFORCEMENT: 'warn' }) === false);
  check('enforce → throws in any realm', throws({ ...EXISTING, TENANT_ENFORCEMENT: 'enforce' }) === true);

  console.log('\nF2 — the plugin, end to end (no database)');
  tenancy.registerTenancy();
  mongoose.set('bufferCommands', false);
  const Probe = mongoose.models.Phase21Probe || mongoose.model('Phase21Probe', new Schema({ title: String }));
  const errorOf = async (fn: () => Promise<unknown>) => {
    try { await fn(); return null; } catch (e) { return e as Error; }
  };
  await withEnvAsync({ ...PLATFORM, TENANT_ENFORCEMENT: 'warn' }, async () => {
    const e1 = await errorOf(() => Probe.find({}).exec());
    check('platform + warn: find() with no context → TenantContextMissing', e1?.name === 'TenantContextMissing', String(e1?.name));
    const e2 = await errorOf(() => Probe.create({ title: 'x' }));
    check('platform + warn: create() with no context → TenantContextMissing', e2?.name === 'TenantContextMissing', String(e2?.name));
    const e3 = await errorOf(() => Probe.aggregate([{ $match: {} }]).exec());
    check('platform + warn: aggregate() with no context → TenantContextMissing', e3?.name === 'TenantContextMissing', String(e3?.name));
    const e4 = await errorOf(() => tenancy.runWithTenant({ orgId: '64b0000000000000000000aa', source: 'script' }, () => Probe.find({}).exec()));
    check('explicit runWithTenant is not refused (reaches the driver)', e4?.name !== 'TenantContextMissing', String(e4?.name));
    const e5 = await errorOf(() => tenancy.withoutTenantScope('phase21:test', () => Probe.find({}).exec()));
    check('named withoutTenantScope is not refused (reaches the driver)', e5?.name !== 'TenantContextMissing', String(e5?.name));
  });
  await withEnvAsync({ ...EXISTING, TENANT_ENFORCEMENT: 'warn' }, async () => {
    const e = await errorOf(() => Probe.find({}).exec());
    check('existing realm + warn: no context is NOT refused (Abhigyan behaviour kept)', e?.name !== 'TenantContextMissing', String(e?.name));
  });

  console.log('\nF2 — public library routes allowlisted by name');
  const discovery = PUBLIC_ROUTE_ALLOWLIST.filter((e: any) => e.reason === 'public:discovery');
  check('nine public:discovery entries', discovery.length === 9, String(discovery.length));
  check('all GET, all public-global', discovery.every((e: any) => e.method === 'GET' && e.classification === 'public-global'));
  check('none is flagged tenantData', discovery.every((e: any) => !e.tenantData));
  check('GET /api/public/home matches', findPublicRoute('GET', '/api/public/home')?.reason === 'public:discovery');
  check('GET /api/public/tests/<id> matches', findPublicRoute('GET', '/api/public/tests/64b0000000000000000000cc')?.reason === 'public:discovery');
  check('POST /api/public/tests does not match', findPublicRoute('POST', '/api/public/tests') === null);
  check('GET /api/public/tests/<id>/attempts does not match', findPublicRoute('GET', '/api/public/tests/x/attempts') === null);

  console.log(`\n${failed === 0 ? '' : 'PHASE 2.1 TESTS FAILED — '}${passed}/${passed + failed} checks passed.`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
