/**
 * The one decision for "what session does this sign-in get?" (Phase 2.1, F1).
 *
 * Every endpoint that issues an institute user's session — login, register,
 * learner register, change password — asks here, so the SaaS runtime cannot
 * grow a second, weaker path again. Before 2.1 each endpoint decided for
 * itself, and three of them could issue a 30-day audience-less token.
 *
 *   /api (existing realm, Abhigyan Gurukul)   UNCHANGED: a refreshable pair when
 *                                            asked, otherwise the legacy token
 *                                            the installed apps understand.
 *   SaaS runtime (platform realm)            a refreshable pair (15-minute
 *                                            `tenant` access token + rotating
 *                                            refresh token, platform issuer).
 *                                            A client that does not ask is
 *                                            refused 426 CLIENT_UPDATE_REQUIRED,
 *                                            unless the operator explicitly set
 *                                            PLATFORM_REQUIRE_REFRESH=false.
 */
import { serviceRealm, type ServiceRealm } from '../realm/realm';
import { CLIENT_UPDATE_REQUIRED, platformRequiresRefresh, type SessionRefusal } from './platformSessionPolicy';
import { signSessionPair, signSessionToken, type SessionPair } from './tokens';

export interface SessionClaims {
  id: string;
  role?: string;
  orgId?: string | null;
  tokenVersion: number;
}

export type SessionGrant =
  | { kind: 'pair'; session: SessionPair }
  | { kind: 'single'; token: string }
  | ({ kind: 'refused' } & SessionRefusal);

export function grantSession(
  claims: SessionClaims,
  opts: { wantsRefresh: boolean; realm?: ServiceRealm; env?: NodeJS.ProcessEnv },
): SessionGrant {
  const realm = opts.realm ?? serviceRealm();
  if (opts.wantsRefresh) return { kind: 'pair', session: signSessionPair(claims) };
  if (realm === 'platform' && platformRequiresRefresh(opts.env)) {
    return { kind: 'refused', ...CLIENT_UPDATE_REQUIRED };
  }
  return { kind: 'single', token: signSessionToken(claims) };
}

/** Did the client ask for a refreshable session? */
export function wantsRefreshSession(body: unknown): boolean {
  return (body as { session?: unknown } | null | undefined)?.session === 'refresh';
}

/**
 * The refusal a sign-in WILL get, decided before any work is done (an account
 * created, a password checked); null when a session will be granted.
 */
export function sessionRefusalFor(
  body: unknown,
  realm: ServiceRealm = serviceRealm(),
  env: NodeJS.ProcessEnv = process.env,
): SessionRefusal | null {
  if (wantsRefreshSession(body)) return null;
  return realm === 'platform' && platformRequiresRefresh(env) ? { ...CLIENT_UPDATE_REQUIRED } : null;
}
