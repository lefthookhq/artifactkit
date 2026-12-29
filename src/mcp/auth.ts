/**
 * Who is calling. The MCP surface is optional-auth by design: a laptop deployment with no auth is a
 * legitimate configuration, and mounting artifactkit inside a server that already authenticates must
 * not force a second login.
 *
 * Three policies cover the deployments people actually have:
 *
 *   anonymous    every caller is one local owner (dev, personal, behind a VPN)
 *   bearer       a static token per owner, compared in constant time
 *   delegated    the host MCP server already resolved a principal; take its word for it
 *   oidc         the caller brings a signed token; see `oidc.ts`
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { forbidden } from '../domain/errors.ts';
import { oidcAuth } from './oidc.ts';

export interface Principal {
  /** Owner of everything this caller publishes. Scope the store by this and auth is done. */
  readonly id: string;
  readonly label?: string;
  /**
   * The caller's organisation, when the host has one. Stored as `ArtifactMeta.ownerOrg` at publish if the
   * store keeps it (`keepsOwnerOrg`). The kit never reads it to authorise; a host's own policy does.
   */
  readonly org?: string;
}

export interface AuthPolicy {
  readonly name: 'anonymous' | 'bearer' | 'delegated' | 'oidc';
  /** Resolve the caller, or throw `forbidden`. `context` is whatever the host server passes along. */
  authenticate(context: AuthContext): Promise<Principal>;
}

export interface AuthContext {
  /** `Authorization` header value, when the transport has one. */
  readonly authorization?: string;
  /** A principal the host server already resolved (delegated policy only). */
  readonly principal?: Principal;
}

export function anonymousAuth(owner = 'local'): AuthPolicy {
  if (owner.trim().length === 0) throw new Error('anonymousAuth needs an owner name');
  return { name: 'anonymous', authenticate: async () => ({ id: owner }) };
}

/**
 * Tokens map to owners. Tokens are hashed in memory and compared with `timingSafeEqual`, so a
 * timing probe cannot walk the table; the map is small by design (one token per person).
 */
export function bearerAuth(tokens: Record<string, string>): AuthPolicy {
  const table = Object.entries(tokens).map(([token, owner]) => ({
    digest: createHash('sha256').update(token).digest(),
    owner,
  }));
  if (table.length === 0) throw new Error('bearerAuth needs at least one token');

  return {
    name: 'bearer',
    async authenticate({ authorization }) {
      const presented = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? '')?.[1];
      if (!presented) throw forbidden('A bearer token is required');
      const digest = createHash('sha256').update(presented).digest();
      for (const entry of table) {
        if (timingSafeEqual(entry.digest, digest)) return { id: entry.owner };
      }
      throw forbidden('That token is not recognised');
    },
  };
}

/** Mount inside an existing MCP server: it has already authenticated, so trust its principal. */
export function delegatedAuth(fallbackOwner = 'anonymous'): AuthPolicy {
  return {
    name: 'delegated',
    async authenticate({ principal }) {
      return principal ?? { id: fallbackOwner };
    },
  };
}

/** Parses `ARTIFACTKIT_TOKENS="tok_a=alex,tok_b=priya"`. */
export function tokensFromEnv(value: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (value ?? '').split(',')) {
    const [token, owner] = pair.split('=').map((s) => s.trim());
    if (token && owner) out[token] = owner;
  }
  return out;
}

export function authFromEnv(env: Record<string, string | undefined>): AuthPolicy {
  const mode = (env.ARTIFACTKIT_AUTH ?? 'anonymous').toLowerCase();
  if (mode === 'none' || mode === 'anonymous') return anonymousAuth(env.ARTIFACTKIT_OWNER ?? 'local');
  if (mode === 'bearer') {
    const tokens = tokensFromEnv(env.ARTIFACTKIT_TOKENS);
    if (Object.keys(tokens).length === 0) throw new Error('ARTIFACTKIT_AUTH=bearer needs ARTIFACTKIT_TOKENS');
    return bearerAuth(tokens);
  }
  if (mode === 'delegated') return delegatedAuth(env.ARTIFACTKIT_OWNER ?? 'anonymous');
  if (mode === 'oidc') {
    const issuer = env.ARTIFACTKIT_OIDC_ISSUER;
    const audience = env.ARTIFACTKIT_OIDC_AUDIENCE;
    if (!issuer || !audience) throw new Error('ARTIFACTKIT_AUTH=oidc needs ARTIFACTKIT_OIDC_ISSUER and ARTIFACTKIT_OIDC_AUDIENCE');
    return oidcAuth({
      issuer,
      audience,
      // Providers put their key set somewhere else often enough that the URL stays overridable.
      jwks: env.ARTIFACTKIT_OIDC_JWKS ?? `${issuer.replace(/\/+$/, '')}/.well-known/jwks.json`,
      allowedDomains: (env.ARTIFACTKIT_OIDC_DOMAINS ?? '')
        .split(',')
        .map((d) => d.trim())
        .filter(Boolean),
    });
  }
  throw new Error(`Unknown ARTIFACTKIT_AUTH: ${mode} (use none, bearer, delegated or oidc)`);
}
