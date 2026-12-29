import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign, type KeyObject } from 'node:crypto';
import { oidcAuth, type JsonWebKeySet } from '../src/mcp/oidc.ts';
import { authFromEnv } from '../src/mcp/auth.ts';
import { DomainError } from '../src/domain/errors.ts';

const ISSUER = 'https://accounts.example.com';
const AUDIENCE = 'artifactkit-api';
const NOW = 1_800_000_000_000; // fixed clock: 2027-01-15T08:00:00Z

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { publicKey: otherKey, privateKey: otherPrivateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

const pubJwk = (key: KeyObject, kid: string) => ({ ...key.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' });
const jwks: JsonWebKeySet = { keys: [pubJwk(publicKey, 'k1')] };

const b64url = (value: string | Buffer): string =>
  Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

interface TokenOptions {
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  key?: KeyObject;
}

const sign = ({ claims = {}, header = {}, key = privateKey }: TokenOptions = {}): string => {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1', ...header }));
  const payload = b64url(
    JSON.stringify({
      iss: ISSUER,
      sub: 'user-123',
      aud: AUDIENCE,
      iat: Math.floor(NOW / 1000) - 10,
      exp: Math.floor(NOW / 1000) + 300,
      email: 'alex@acme.example',
      email_verified: true,
      ...claims,
    }),
  );
  const signature = createSign('RSA-SHA256').update(`${head}.${payload}`).sign(key);
  return `${head}.${payload}.${b64url(signature)}`;
};

let calls = 0;
const policy = (overrides: Record<string, unknown> = {}) =>
  oidcAuth({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwks: async () => {
      calls += 1;
      return jwks;
    },
    now: () => NOW,
    ...overrides,
  });

const rejects = async (token: string, pattern: RegExp, overrides: Record<string, unknown> = {}) => {
  await assert.rejects(
    () => policy(overrides).authenticate({ authorization: `Bearer ${token}` }),
    (error: unknown) => {
      assert.ok(error instanceof DomainError, `expected a DomainError, got ${String(error)}`);
      assert.equal(error.code, 'forbidden');
      assert.match(error.message, pattern);
      return true;
    },
  );
};

test('a valid token resolves the principal from sub and carries the email as a label', async () => {
  const principal = await policy().authenticate({ authorization: `Bearer ${sign()}` });
  assert.deepEqual(principal, { id: 'user-123', label: 'alex@acme.example' });
});

test('the owner id can come from the email claim when the host keys on people, not accounts', async () => {
  const principal = await policy({ ownerClaim: 'email' }).authenticate({ authorization: `Bearer ${sign()}` });
  assert.equal(principal.id, 'alex@acme.example');
});

test('audience arrays are honoured, because one provider often fronts an API and a console', async () => {
  const token = sign({ claims: { aud: ['another-app', AUDIENCE] } });
  assert.equal((await policy().authenticate({ authorization: `Bearer ${token}` })).id, 'user-123');
});

test('a trailing slash on the configured issuer does not lock everyone out', async () => {
  const principal = await policy({ issuer: `${ISSUER}/` }).authenticate({ authorization: `Bearer ${sign()}` });
  assert.equal(principal.id, 'user-123');
});

test('an expired token is refused, and the clock skew is a knob not a hardcode', async () => {
  const expired = sign({ claims: { exp: Math.floor(NOW / 1000) - 120 } });
  await rejects(expired, /expired/);
  await assert.doesNotReject(() => policy({ clockSkewSeconds: 300 }).authenticate({ authorization: `Bearer ${expired}` }));
});

test('issuer, audience, signature and key id are all checked, each with its own refusal', async () => {
  await rejects(sign({ claims: { iss: 'https://evil.example.com' } }), /issued by someone else/);
  await rejects(sign({ claims: { aud: 'somebody-elses-api' } }), /different audience/);
  await rejects(sign({ key: otherPrivateKey }), /failed signature verification/);
  await rejects(sign({ header: { kid: 'missing' } }), /does not publish/);
});

test('alg none and unknown algorithms never pass, even with a valid-looking payload', async () => {
  const head = b64url(JSON.stringify({ alg: 'none', typ: 'JWT', kid: 'k1' }));
  const payload = b64url(JSON.stringify({ iss: ISSUER, sub: 'x', aud: AUDIENCE, exp: Math.floor(NOW / 1000) + 300 }));
  await rejects(`${head}.${payload}.`, /algorithm is not accepted \(none\)/);
});

test('a not-yet-valid token is refused', async () => {
  await rejects(sign({ claims: { nbf: Math.floor(NOW / 1000) + 600 } }), /not valid yet/);
});

test('domain restriction reads email and the Google hd claim, and refuses the rest', async () => {
  const restricted = { allowedDomains: ['acme.example'] };
  const inside = await policy(restricted).authenticate({ authorization: `Bearer ${sign()}` });
  assert.equal(inside.id, 'user-123');

  const hdOnly = sign({ claims: { email: undefined, hd: 'acme.example' } });
  assert.equal((await policy(restricted).authenticate({ authorization: `Bearer ${hdOnly}` })).id, 'user-123');

  const outside = sign({ claims: { email: 'someone@gmail.example' } });
  await rejects(outside, /not in a domain this deployment allows/, restricted);

  const subdomainTrick = sign({ claims: { email: 'alex@evil-acme.example' } });
  await rejects(subdomainTrick, /not in a domain this deployment allows/, restricted);
});

test('an unverified email is a claim the holder made, so it cannot pass a domain check', async () => {
  const token = sign({ claims: { email_verified: false } });
  await rejects(token, /no verified email address/, { allowedDomains: ['acme.example'] });
});

test('a token with no usable owner claim is refused rather than silently shared', async () => {
  await rejects(sign({ claims: { sub: '' } }), /carries no sub/);
});

test('missing, malformed and non-bearer credentials are refused', async () => {
  const auth = policy();
  await assert.rejects(() => auth.authenticate({}), /bearer token is required/);
  await assert.rejects(() => auth.authenticate({ authorization: 'Basic dXNlcjpwYXNz' }), /bearer token is required/);
  await assert.rejects(() => auth.authenticate({ authorization: 'Bearer not.a.jwt.at.all' }), /well-formed JWT/);
  await assert.rejects(() => auth.authenticate({ authorization: 'Bearer abc.def' }), /well-formed JWT/);
});

test('the key set is cached, and a rotated kid triggers exactly one refetch', async () => {
  calls = 0;
  const rotating = oidcAuth({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwks: async () => {
      calls += 1;
      return calls === 1 ? jwks : { keys: [...jwks.keys, pubJwk(otherKey, 'k2')] };
    },
    now: () => NOW,
  });
  await rotating.authenticate({ authorization: `Bearer ${sign()}` });
  await rotating.authenticate({ authorization: `Bearer ${sign()}` });
  assert.equal(calls, 1, 'a warm cache must not fetch per request');

  const rotated = await rotating.authenticate({ authorization: `Bearer ${sign({ header: { kid: 'k2' }, key: otherPrivateKey })}` });
  assert.equal(rotated.id, 'user-123');
  assert.equal(calls, 2, 'one refetch for the new kid, not a loop');
});

test('a provider that publishes encryption keys alongside signing keys still verifies', async () => {
  const mixed = oidcAuth({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwks: async () => ({ keys: [{ ...pubJwk(publicKey, 'enc'), use: 'enc' }, pubJwk(publicKey, 'k1')] }),
    now: () => NOW,
  });
  const principal = await mixed.authenticate({ authorization: `Bearer ${sign()}` });
  assert.equal(principal.id, 'user-123');
});

test('misconfiguration fails at construction, not on the first request', () => {
  assert.throws(() => oidcAuth({ issuer: 'http://insecure.example.com', audience: AUDIENCE, jwks: async () => jwks }), /https issuer/);
  assert.throws(() => oidcAuth({ issuer: ISSUER, audience: ' ', jwks: async () => jwks }), /needs an audience/);
  assert.throws(() => oidcAuth({ issuer: ISSUER, audience: AUDIENCE, jwks: 'http://keys.example.com/jwks.json' }), /https jwks/);
  assert.throws(
    () => oidcAuth({ issuer: ISSUER, audience: AUDIENCE, jwks: 'https://attacker.example.com/.well-known/jwks.json' }),
    /not on the issuer's origin/,
  );
});

test('authFromEnv wires oidc from environment variables and rejects a half-configured setup', () => {
  const auth = authFromEnv({
    ARTIFACTKIT_AUTH: 'oidc',
    ARTIFACTKIT_OIDC_ISSUER: ISSUER,
    ARTIFACTKIT_OIDC_AUDIENCE: AUDIENCE,
    ARTIFACTKIT_OIDC_DOMAINS: 'acme.example, other.example',
  });
  assert.equal(auth.name, 'oidc');
  assert.throws(() => authFromEnv({ ARTIFACTKIT_AUTH: 'oidc', ARTIFACTKIT_OIDC_ISSUER: ISSUER }), /needs ARTIFACTKIT_OIDC_ISSUER and ARTIFACTKIT_OIDC_AUDIENCE/);
});
