/**
 * The fourth policy: `oidc`. The caller presents an OIDC access token (or ID token) as a bearer
 * credential and the kit verifies it locally against the provider's published JWKS. Nothing is
 * stored per session and nothing is called per request once the key set is cached, so a laptop
 * deployment with one user and a company deployment behind Google Workspace run the same code.
 *
 * This is deliberately not an OAuth client: the kit never runs the redirect flow. Whatever mints
 * the token (a CLI, an MCP host, a web console) keeps that job, which is what lets the same adapter
 * serve Google, Microsoft Entra, Okta, Auth0 and Keycloak — they all speak OIDC.
 *
 * The owner id comes from a claim (`sub` by default). That is the whole coupling: scope the store by
 * the principal and authorisation is done. Domain restriction is the one policy knob kept here
 * because it is the thing "sign in with our company account" actually means.
 */

import { createPublicKey, verify as verifySignature, type JsonWebKeyInput } from 'node:crypto';
import { forbidden } from '../domain/errors.ts';
import type { AuthContext, AuthPolicy, Principal } from './auth.ts';

export interface OidcClaims {
  readonly iss: string;
  readonly sub: string;
  readonly aud: string | readonly string[];
  readonly exp: number;
  readonly iat?: number;
  readonly nbf?: number;
  /** Present on tokens from interactive sign-ins; the domain check reads it. */
  readonly email?: string;
  /** Google Workspace hosted domain, when the provider supplies one. */
  readonly hd?: string;
  readonly preferred_username?: string;
  readonly name?: string;
  readonly [claim: string]: unknown;
}

/**
 * Just enough of a JWK to verify with. Structural on purpose: the DOM and Node typings disagree
 * about `JsonWebKey`, and a provider may publish fields neither knows about.
 */
export interface SigningJwk {
  readonly kty?: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly n?: string;
  readonly e?: string;
  readonly [field: string]: unknown;
}

export interface JsonWebKeySet {
  readonly keys: readonly SigningJwk[];
}

export interface OidcAuthOptions {
  /** Exact `iss` to accept. A trailing slash is tolerated on both sides. */
  readonly issuer: string;
  /** Must appear in `aud` (string or array). */
  readonly audience: string;
  /** HTTPS URL of the JWKS document, or a function returning it (tests, air-gapped hosts). */
  readonly jwks: string | (() => Promise<JsonWebKeySet>);
  /** Email domains allowed to sign in; `example.com` also matches a Google `hd` claim. Empty = all. */
  readonly allowedDomains?: readonly string[];
  /** Claim that becomes `Principal.id`. Default `sub`. */
  readonly ownerClaim?: 'sub' | 'email' | 'preferred_username';
  /** Signature algorithms accepted. Default RS256 only — never `none`. */
  readonly algorithms?: readonly string[];
  /** Tolerance for clock drift on `exp`, `nbf` and `iat`. Default 60 seconds. */
  readonly clockSkewSeconds?: number;
  /** How long a fetched key set is trusted. Default 300 seconds. */
  readonly cacheSeconds?: number;
  /** Injection points so tests need no network and no wall clock. */
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

const DEFAULT_ALGORITHMS = ['RS256'] as const;
const JWKS_PATH = /^\/\.well-known\/jwks\.json$/;

const b64url = (part: string): Buffer => {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw forbidden('That token is not a well-formed JWT');
  return Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
};

const decodeJson = (part: string, what: string): Record<string, unknown> => {
  try {
    const value = JSON.parse(b64url(part).toString('utf8')) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through to the one error callers can act on
  }
  throw forbidden(`That token's ${what} is not JSON`);
};

const normaliseIssuer = (value: string): string => value.replace(/\/+$/, '');

/** `https://accounts.google.com` and `https://acme.okta.com` both have this shape; require TLS. */
const assertIssuerShape = (issuer: string): void => {
  if (!/^https:\/\/[^/]+/i.test(issuer)) throw new Error(`oidcAuth needs an https issuer, got ${issuer}`);
};

/**
 * `aud` may be a string or an array (the spec allows both, and tokens that carry several audiences
 * are common when one provider fronts an API and a UI).
 */
const audienceMatches = (aud: unknown, expected: string): boolean =>
  typeof aud === 'string' ? aud === expected : Array.isArray(aud) && aud.some((a) => a === expected);

const emailDomain = (email: string): string => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

const hasString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export function oidcAuth(options: OidcAuthOptions): AuthPolicy {
  const issuer = normaliseIssuer(options.issuer);
  assertIssuerShape(issuer);
  if (options.audience.trim().length === 0) throw new Error('oidcAuth needs an audience');
  const source = options.jwks;
  if (typeof source === 'string') {
    let url: URL;
    try {
      url = new URL(source);
    } catch {
      throw new Error(`oidcAuth needs a jwks URL, got ${source}`);
    }
    if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      // Plain HTTP key sets can be swapped in flight, which defeats the point of verifying at all.
      throw new Error('oidcAuth needs an https jwks URL (localhost is allowed for tests)');
    }
    // A key set that is not the provider's own is a footgun: a typo silently trusts another tenant.
    if (url.origin !== new URL(issuer).origin && JWKS_PATH.test(url.pathname)) {
      throw new Error(`oidcAuth: ${url.href} is not on the issuer's origin; pass a function to override`);
    }
  } else if (typeof source !== 'function') {
    throw new Error('oidcAuth needs a jwks URL or a function returning one');
  }

  const domains = (options.allowedDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean);
  const algorithms = new Set(options.algorithms ?? DEFAULT_ALGORITHMS);
  const skew = options.clockSkewSeconds ?? 60;
  const cacheMs = Math.max(0, options.cacheSeconds ?? 300) * 1000;
  const now = options.now ?? (() => Date.now());
  const doFetch = options.fetch ?? globalThis.fetch;
  const ownerClaim = options.ownerClaim ?? 'sub';

  const keysByKid = new Map<string, SigningJwk>();
  let fetchedAt = 0;
  let inflight: Promise<void> | null = null;

  const load = async (): Promise<void> => {
    const set = typeof source === 'function' ? await source() : await (await doFetch(source)).json() as JsonWebKeySet;
    if (!set || !Array.isArray(set.keys) || set.keys.length === 0) throw forbidden('The provider published no signing keys');
    keysByKid.clear();
    for (const key of set.keys) {
      // `use` is optional; when present it must say "sig", or this key is for encryption.
      if (key.use && key.use !== 'sig') continue;
      if (key.kid) keysByKid.set(key.kid, key);
    }
    fetchedAt = now();
  };

  const refresh = async (): Promise<void> => {
    inflight ??= load().finally(() => {
      inflight = null;
    });
    await inflight;
  };

  const keyFor = async (kid: string): Promise<SigningJwk> => {
    const fresh = now() - fetchedAt < cacheMs;
    if (fresh && keysByKid.has(kid)) return keysByKid.get(kid)!;
    // One refetch per unknown kid: providers rotate keys and a long-lived process must not 403 for a week.
    if (!fresh || !keysByKid.has(kid)) await refresh();
    const key = keysByKid.get(kid);
    if (!key) throw forbidden('That token was signed with a key this provider does not publish');
    return key;
  };

  const authenticate = async ({ authorization }: AuthContext): Promise<Principal> => {
    const presented = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? '')?.[1];
    if (!presented) throw forbidden('A bearer token is required');

    const parts = presented.split('.');
    if (parts.length !== 3) throw forbidden('That token is not a well-formed JWT');
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

    const header = decodeJson(headerPart, 'header');
    const alg = header.alg;
    if (typeof alg !== 'string' || !algorithms.has(alg)) throw forbidden(`That token's algorithm is not accepted (${String(alg)})`);
    if (typeof header.kid !== 'string' || header.kid.length === 0) throw forbidden('That token names no signing key');

    const jwk = await keyFor(header.kid);
    let key;
    try {
      key = createPublicKey({ key: jwk as unknown as JsonWebKeyInput['key'], format: 'jwk' });
    } catch {
      throw forbidden('The provider published a key this runtime cannot read');
    }
    const signed = Buffer.from(`${headerPart}.${payloadPart}`, 'utf8');
    const good = verifySignature(
      alg === 'RS256' || alg === 'PS256' ? 'sha256' : alg === 'RS384' || alg === 'PS384' ? 'sha384' : 'sha512',
      signed,
      alg.startsWith('PS') ? { key, padding: 6 /* RSA_PKCS1_PSS_PADDING */, saltLength: 32 } : key,
      b64url(signaturePart),
    );
    if (!good) throw forbidden('That token failed signature verification');

    const claims = decodeJson(payloadPart, 'payload') as unknown as OidcClaims;
    if (typeof claims.iss !== 'string' || normaliseIssuer(claims.iss) !== issuer) throw forbidden('That token was issued by someone else');
    if (!audienceMatches(claims.aud, options.audience)) throw forbidden('That token was issued for a different audience');

    const seconds = Math.floor(now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp + skew < seconds) throw forbidden('That token has expired');
    if (typeof claims.nbf === 'number' && claims.nbf - skew > seconds) throw forbidden('That token is not valid yet');
    if (typeof claims.iat === 'number' && claims.iat - skew > seconds) throw forbidden('That token is dated in the future');

    if (domains.length > 0) {
      const email = hasString(claims.email) ? claims.email : undefined;
      const hd = hasString(claims.hd) ? claims.hd.toLowerCase() : undefined;
      const domain = email ? emailDomain(email) : undefined;
      if (!(domain && domains.includes(domain)) && !(hd && domains.includes(hd))) {
        throw forbidden('That account is not in a domain this deployment allows');
      }
      // An unverified email is a claim its holder made, not a fact the provider checked.
      if (email && claims.email_verified === false) throw forbidden('That account has no verified email address');
    }

    const owner = claims[ownerClaim];
    if (!hasString(owner)) throw forbidden(`That token carries no ${ownerClaim}`);
    const label = hasString(claims.email) ? claims.email : hasString(claims.name) ? claims.name : undefined;
    return label ? { id: owner, label } : { id: owner };
  };

  return { name: 'oidc', authenticate };
}
