/**
 * Token minting and verification, across three audiences.
 *
 * ── Why audiences and not just roles ────────────────────────────────────────
 * A token minted for one audience is rejected at the door of another, BEFORE
 * any permission or entitlement check runs. That is what makes "a tenant user
 * cannot reach /api/platform/*" a structural property rather than the result of
 * a permission check somewhere being correct. A bug in tenant RBAC cannot
 * escalate into platform access, because the request never gets that far.
 *
 *   tenant    org users on api-platform  -> /api/*, /api/org/*
 *   platform  PlatformUser               -> /api/platform/*
 *   legacy    org users on api-legacy    -> /api/* only
 *
 * ── Legacy compatibility ────────────────────────────────────────────────────
 * The legacy audience exists so api-legacy can keep issuing exactly the token
 * the installed Abhigyan app already understands: same shape, same long expiry,
 * no orgId claim required. Verification accepts a token with NO audience claim
 * at all and treats it as legacy — every token in the field today was minted
 * before this code existed, and rejecting them would log out every user on
 * deploy.
 */

import jwt from 'jsonwebtoken';
import { serviceRealm } from '../realm/realm';
import { TOKEN_ISSUERS, platformNonRefreshTtl } from './platformSessionPolicy';

/**
 * The only signature algorithm this backend issues or accepts (Phase 2.1, F1).
 * Every token is HS256 (jsonwebtoken's default for a string secret); pinning
 * it on verification closes algorithm-substitution attacks and makes the
 * accepted set explicit instead of inferred from the key type.
 */
export const JWT_ALGORITHMS: jwt.Algorithm[] = ['HS256'];

/** Verify a token's signature and expiry with the pinned algorithm. */
export function verifyJwt<T = Record<string, unknown>>(raw: string, key: string = secret()): T {
  return jwt.verify(raw, key, { algorithms: JWT_ALGORITHMS }) as unknown as T;
}

/**
 * The issuer stamped on a token, or nothing.
 *
 * Only the SaaS runtime stamps one: `/api` (Abhigyan Gurukul) keeps its tokens
 * byte-identical to what the installed apps already hold. Verification checks an
 * issuer when one is present; a token minted before Phase 2.1 has none and is
 * still bounded by its audience, its signing key (derived per realm) and its
 * expiry, so it is not refused for lacking one.
 */
function issuerFor(kind: 'tenant' | 'console'): { iss?: string } {
  if (kind === 'console') return { iss: TOKEN_ISSUERS.console };
  return serviceRealm() === 'platform' ? { iss: TOKEN_ISSUERS.tenant } : {};
}

/** A token's issuer, when present, must be the one expected here. */
function assertIssuer(decoded: { iss?: unknown }, expected: string): void {
  if (decoded.iss !== undefined && decoded.iss !== expected) {
    throw new TokenAudienceMismatch(`issuer ${expected}`, `issuer ${String(decoded.iss)}`);
  }
}

export type TokenAudience = 'tenant' | 'platform' | 'legacy';

export interface TenantTokenClaims {
  id: string;
  orgId?: string;
  role?: string;
  tokenVersion?: number;
  aud?: TokenAudience;
}

export interface PlatformTokenClaims {
  id: string;
  role: string;
  tokenVersion?: number;
  aud: 'platform';
}

/** Access-token lifetimes. Legacy keeps its existing 10-year expiry. */
export const TOKEN_TTL = {
  tenant: '15m',
  platform: '15m',
  refresh: '30d',
  /**
   * 3650 days — for clients that cannot refresh, and ONLY them.
   *
   * The installed legacy app has no refresh logic; shortening this would log
   * every user out the moment their current token expired, with no way for the
   * app to recover. So a client that does not ask for a refreshable session
   * still gets this shape — with two changes that do not need the client's
   * cooperation:
   *
   *   revocable   the token carries `tv` (the user's tokenVersion); a password
   *               change, a reset or "sign out everywhere" bumps it and every
   *               outstanding token dies. A token with no `tv` is valid only
   *               while the user has never been revoked (tokenVersion 0).
   *   bounded     an ADMINISTRATOR's session is capped at `legacyAdmin`. An
   *               admin token is the most valuable credential a tenant has.
   *
   * Clients that can refresh (the web panel) ask for `session: 'refresh'` and
   * get a 15-minute access token and a rotating 30-day refresh token instead.
   */
  legacy: '3650d',
  legacyAdmin: '30d',
  /**
   * The longest a platform-console sign-in can last. The console's access
   * token is still `platform` (15 minutes); this bounds the refresh token that
   * renews it, and it is absolute — renewing never extends it. After it, the
   * operator signs in again.
   */
  platformSession: '12h',
} as const;

function secret(): string {
  const value = process.env.JWT_SECRET;
  if (!value) throw new Error('JWT_SECRET is not set');
  return value;
}

export function signTenantToken(claims: Omit<TenantTokenClaims, 'aud'>): string {
  return jwt.sign({ ...claims, aud: 'tenant', ...issuerFor('tenant') }, secret(), { expiresIn: TOKEN_TTL.tenant });
}

export function signPlatformToken(claims: Omit<PlatformTokenClaims, 'aud'>): string {
  return jwt.sign({ ...claims, aud: 'platform', ...issuerFor('console') }, secret(), { expiresIn: TOKEN_TTL.platform });
}

/** The legacy shape: no audience claim, long expiry — byte-compatible. */
export function signLegacyToken(claims: { id: string; role?: string }): string {
  return jwt.sign(claims, secret(), { expiresIn: TOKEN_TTL.legacy });
}

export function signRefreshToken(claims: { id: string; orgId?: string; tokenVersion?: number }): string {
  return jwt.sign({ ...claims, aud: 'refresh', ...issuerFor('tenant') }, secret(), { expiresIn: TOKEN_TTL.refresh });
}

export class TokenAudienceMismatch extends Error {
  readonly code = 'TOKEN_AUDIENCE_MISMATCH';
  constructor(expected: string, actual: string) {
    super(`This credential is not valid here (expected ${expected}, got ${actual}).`);
    this.name = 'TokenAudienceMismatch';
  }
}

/**
 * Verify a token and assert its audience.
 *
 * A token with NO `aud` claim is treated as `legacy` — see the header. That is
 * a deliberate compatibility decision, not an oversight, and it means a legacy
 * token can never satisfy `expected: 'platform'`.
 */
export function verifyToken<T extends { aud?: string }>(
  raw: string,
  expected: TokenAudience,
): T {
  const decoded = verifyJwt<T & { iss?: string }>(raw);
  const actual = (decoded.aud ?? 'legacy') as TokenAudience;

  if (actual !== expected) throw new TokenAudienceMismatch(expected, actual);
  if (expected === 'platform') assertIssuer(decoded, TOKEN_ISSUERS.console);
  if (expected === 'tenant' && serviceRealm() === 'platform') assertIssuer(decoded, TOKEN_ISSUERS.tenant);
  return decoded;
}

/** Verify without asserting an audience — for middleware that branches on it. */
export function verifyAny<T extends { aud?: string }>(raw: string): T & { aud: TokenAudience } {
  const decoded = verifyJwt<T>(raw);
  return { ...decoded, aud: (decoded.aud ?? 'legacy') as TokenAudience };
}

/**
 * The session token the login endpoints issue.
 *
 * ── Why this is not `signTenantToken` ───────────────────────────────────────
 * P2 minted `tenant` tokens with a 15-minute expiry and an `aud` claim. Neither
 * is safe here: the installed Abhigyan app has no refresh logic, so a 15-minute
 * token logs every user out fifteen minutes after deploy with no way back, and
 * a client that pins `aud: 'tenant'` cannot also be accepted by api-legacy.
 *
 * So this is the LEGACY SHAPE, byte-compatible with what production issues
 * today — same claims, same 3650-day expiry, no `aud` — with exactly one
 * addition: `orgId`, and only when the user actually has one.
 *
 * That single claim is what makes claim-mode multi-tenancy possible at all.
 * Without it `tenantContextMiddleware` finds no organization on an
 * authenticated request, `/api/me/context` returns `organization: null`, and no
 * client can ever be tenant-aware. With it, one deployment serves every
 * organization and the tenant is decided by who logged in.
 *
 * Additive by construction:
 *   - api-legacy runs pinned, where the claim is never consulted.
 *   - the installed app ignores unknown claims.
 *   - a user with no orgId (pre-backfill) gets precisely today's token.
 */
export function signSessionToken(claims: {
  id: string;
  role?: string;
  orgId?: string | null;
  tokenVersion?: number;
}): string {
  const payload: Record<string, unknown> = { id: claims.id };
  if (claims.role) payload.role = claims.role;
  if (claims.orgId) payload.orgId = String(claims.orgId);
  if (typeof claims.tokenVersion === 'number') payload.tv = claims.tokenVersion;
  // On the organization platform a non-refreshable token never lasts ten
  // years (core/auth/platformSessionPolicy); /api keeps its historical shape.
  //
  // Phase 2.1 (F1): on the platform it is also never audience-less. It is a
  // `tenant` token with the platform issuer, so the SaaS runtime can refuse
  // every audience-less session outright. It is only issued at all when the
  // operator has explicitly allowed non-refreshing clients
  // (PLATFORM_REQUIRE_REFRESH=false — see core/auth/sessionGrant).
  if (serviceRealm() === 'platform') {
    Object.assign(payload, { aud: 'tenant' }, issuerFor('tenant'));
    return jwt.sign(payload, secret(), { expiresIn: platformNonRefreshTtl() as jwt.SignOptions['expiresIn'] });
  }
  const ttl = claims.role === 'admin' ? TOKEN_TTL.legacyAdmin : TOKEN_TTL.legacy;
  return jwt.sign(payload, secret(), { expiresIn: ttl as jwt.SignOptions['expiresIn'] });
}

export interface SessionPair {
  token: string;
  refreshToken: string;
  /** Seconds until `token` expires, for the client's refresh timer. */
  expiresIn: number;
}

/**
 * A refreshable session: a short access token and a rotating refresh token.
 *
 * The access token is a `tenant` token (accepted by authMiddleware exactly like
 * a session token) that lives 15 minutes. The refresh token is audience
 * `refresh`, so it can never be presented as an access token, and it carries
 * `tv` so revoking the user kills it too.
 */
export function signSessionPair(claims: {
  id: string;
  role?: string;
  orgId?: string | null;
  tokenVersion: number;
}): SessionPair {
  const access: Record<string, unknown> = { id: claims.id, tv: claims.tokenVersion, aud: 'tenant', ...issuerFor('tenant') };
  if (claims.role) access.role = claims.role;
  if (claims.orgId) access.orgId = String(claims.orgId);
  const refresh: Record<string, unknown> = { id: claims.id, tv: claims.tokenVersion, aud: 'refresh', ...issuerFor('tenant') };
  if (claims.orgId) refresh.orgId = String(claims.orgId);
  return {
    token: jwt.sign(access, secret(), { expiresIn: TOKEN_TTL.tenant }),
    refreshToken: jwt.sign(refresh, secret(), { expiresIn: TOKEN_TTL.refresh }),
    expiresIn: 15 * 60,
  };
}

/** Verify a refresh token. Throws on anything that is not one. */
export function verifyRefreshToken(raw: string): { id: string; tv?: number; orgId?: string } {
  const decoded = verifyJwt<{ id?: string; tv?: number; orgId?: string; aud?: string; iss?: string }>(raw);
  if (decoded.aud !== 'refresh' || !decoded.id) throw new TokenAudienceMismatch('refresh', String(decoded.aud ?? 'legacy'));
  if (serviceRealm() === 'platform') assertIssuer(decoded, TOKEN_ISSUERS.tenant);
  return { id: decoded.id, tv: decoded.tv, orgId: decoded.orgId };
}

export interface PlatformSession {
  /** A `platform` access token — 15 minutes, exactly as before. */
  token: string;
  /** Renews the access token until `TOKEN_TTL.platformSession` after sign-in. */
  refreshToken: string;
  /** Seconds until `token` expires. */
  expiresIn: number;
}

/**
 * A platform-console sign-in: the usual 15-minute platform token, plus a
 * refresh token so the console can renew it instead of dropping the operator
 * every 15 minutes.
 *
 * The refresh token's audience is `platform-refresh`, so it is refused as an
 * access token everywhere — `platformAuthMiddleware` asserts `platform`, the
 * tenant middleware accepts only `tenant`/legacy, and the tenant refresh
 * endpoint only `refresh`. It carries the account's `tokenVersion`, so
 * disabling the account (which bumps it) kills it at once. It is not rotated:
 * renewing returns a new access token only, so the sign-in still ends
 * `TOKEN_TTL.platformSession` after it began.
 */
export function signPlatformSession(claims: {
  id: string;
  role: string;
  tokenVersion?: number;
}): PlatformSession {
  const refresh: Record<string, unknown> = {
    id: claims.id,
    aud: 'platform-refresh',
    ...issuerFor('console'),
  };
  if (typeof claims.tokenVersion === 'number')
    refresh.tokenVersion = claims.tokenVersion;
  return {
    token: signPlatformToken(claims),
    refreshToken: jwt.sign(refresh, secret(), {
      expiresIn: TOKEN_TTL.platformSession,
    }),
    expiresIn: 15 * 60,
  };
}

/** Verify a platform refresh token. Throws on anything that is not one. */
export function verifyPlatformRefreshToken(raw: string): {
  id: string;
  tokenVersion?: number;
} {
  const decoded = verifyJwt<{
    id?: string;
    tokenVersion?: number;
    aud?: string;
    iss?: string;
  }>(raw);
  if (decoded.aud !== 'platform-refresh' || !decoded.id) {
    throw new TokenAudienceMismatch(
      'platform-refresh',
      String(decoded.aud ?? 'legacy'),
    );
  }
  assertIssuer(decoded, TOKEN_ISSUERS.console);
  return { id: decoded.id, tokenVersion: decoded.tokenVersion };
}
