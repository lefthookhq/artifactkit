/**
 * The share password hasher port (`SharePasswordHasher`, ADR 0011 section 4).
 *
 * The rules under test: the built-in PBKDF2 is the default and writes exactly what it always did; a
 * host's hasher writes new hashes and every configured format verifies by prefix; an unknown prefix
 * fails closed; and verification itself never writes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createArtifactHandler } from '../src/http/handler.ts';
import { createArtifactTools } from '../src/mcp/tools.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { memoryHarness, PAGE } from './helpers.ts';
import { publishArtifact, shareArtifact } from '../src/application/artifacts.ts';
import {
  constantTimeEqual,
  hashSharePassword,
  pbkdf2Hasher,
  verifySharePassword,
  type SharePasswordHasher,
  type SharePasswordStale,
} from '../src/application/share-password.ts';

const PASSWORD = 'correct horse battery';

/** A deliberately simple second format: sha256 over a salt, compared with node's timingSafeEqual. */
const demoHasher = (prefix = 'argon2id$', calls: string[] = []): SharePasswordHasher => {
  const digest = (password: string, salt: string) => createHash('sha256').update(`${salt}:${password}`).digest('hex');
  return {
    prefix,
    async hash(password) {
      calls.push('hash');
      return `${prefix}s1$${digest(password, 's1')}`;
    },
    async verify(password, stored) {
      calls.push('verify');
      const [salt, hex] = stored.slice(prefix.length).split('$');
      if (!salt || !hex) return false;
      const a = Buffer.from(digest(password, salt));
      const b = Buffer.from(hex);
      return a.length === b.length && timingSafeEqual(a, b);
    },
    needsRehash(stored) {
      calls.push('needsRehash');
      return stored.includes('$s0$');
    },
  };
};

const storedHash = async (deps: Awaited<ReturnType<typeof memoryHarness>>['deps'], id: string) =>
  (await deps.store.get(id as never))?.sharePasswordHash ?? '';

test('default: the built-in PBKDF2 round-trips and keeps its stored format', async () => {
  const stored = await hashSharePassword(PASSWORD);
  assert.match(stored, /^pbkdf2-sha256\$210000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(await verifySharePassword(PASSWORD, stored), true);
  assert.equal(await verifySharePassword('nope nope', stored), false);
  assert.equal(pbkdf2Hasher.prefix, 'pbkdf2-sha256$');
  assert.equal(await pbkdf2Hasher.verify(PASSWORD, await pbkdf2Hasher.hash(PASSWORD)), true);

  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'T', html: PAGE, owner: 'alex' });
  await shareArtifact(harness.deps, { id: meta.id, by: 'alex', password: PASSWORD });
  assert.match(await storedHash(harness.deps, meta.id), /^pbkdf2-sha256\$/);
});

test('a custom hasher writes new hashes, and the gate unlocks with them', async () => {
  const harness = await memoryHarness();
  const deps = { ...harness.deps, passwordHasher: demoHasher() };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  const { token } = await shareArtifact(deps, { id: meta.id, by: 'alex', password: PASSWORD });
  const stored = await storedHash(deps, meta.id);
  assert.match(stored, /^argon2id\$/);

  const handler = createArtifactHandler({ deps, artifactsHost: 'artifacts.test', frameAncestors: [] });
  const post = (password: string) =>
    handler(new Request(`https://artifacts.test/s/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password }).toString(),
    }));
  assert.equal((await post('wrong wrong')).status, 401);
  assert.equal((await post(PASSWORD)).status, 303);
});

test('mixed formats: an old PBKDF2 hash and a new custom hash both verify', async () => {
  const oldHash = await hashSharePassword(PASSWORD);
  const custom = demoHasher();
  const config = { passwordHasher: custom };
  const newHash = await hashSharePassword(PASSWORD, config);
  assert.match(newHash, /^argon2id\$/);
  assert.equal(await verifySharePassword(PASSWORD, oldHash, config), true, 'built-in is implicitly accepted');
  assert.equal(await verifySharePassword(PASSWORD, newHash, config), true);
  assert.equal(await verifySharePassword('wrong wrong', newHash, config), false);
  assert.equal(await verifySharePassword('wrong wrong', oldHash, config), false);
  // An accepted-only hasher verifies without writing.
  const legacy = demoHasher('scrypt$');
  const legacyHash = await legacy.hash(PASSWORD);
  assert.equal(await verifySharePassword(PASSWORD, legacyHash, { passwordHashers: [legacy] }), true);
  assert.equal(await verifySharePassword(PASSWORD, legacyHash, config), false, 'not accepted unless configured');
});

test('an unknown prefix fails closed, and so does a hasher that throws or answers loosely', async () => {
  const config = { passwordHasher: demoHasher() };
  for (const junk of ['', 'plain-text', 'md5$abc', 'scrypt$abc', 'argon2id']) {
    assert.equal(await verifySharePassword(PASSWORD, junk, config), false, junk);
  }
  const throwing: SharePasswordHasher = { prefix: 'boom$', hash: async () => 'boom$x', verify: async () => { throw new Error('secret leak'); } };
  assert.equal(await verifySharePassword(PASSWORD, 'boom$x', { passwordHashers: [throwing] }), false);
  const loose = { prefix: 'loose$', hash: async () => 'loose$x', verify: async () => 'yes' as unknown as boolean };
  assert.equal(await verifySharePassword(PASSWORD, 'loose$x', { passwordHashers: [loose] }), false, 'only exactly true passes');
});

test('a hasher whose output lacks its prefix is refused rather than stored unverifiable', async () => {
  const bad: SharePasswordHasher = { prefix: 'x$', hash: async () => 'no-prefix', verify: async () => true };
  await assert.rejects(hashSharePassword(PASSWORD, { passwordHasher: bad }), /starts with its prefix/);
});

test('a malformed configuration fails at construction', async () => {
  const harness = await memoryHarness();
  const dup = { ...harness.deps, passwordHasher: demoHasher('a$'), passwordHashers: [demoHasher('a$')] };
  assert.throws(() => createArtifactTools(dup, { auth: anonymousAuth('alex') }), /claim the prefix/);
  const empty = { ...harness.deps, passwordHasher: demoHasher('') };
  assert.throws(() => createArtifactTools(empty, { auth: anonymousAuth('alex') }), /non-empty prefix/);
  assert.throws(() => createArtifactHandler({ deps: dup, artifactsHost: 'artifacts.test', frameAncestors: [] }), /claim the prefix/);
});

test('constant-time comparison is the one compare, and behaves', () => {
  assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
  assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
  assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])), false);
  assert.equal(constantTimeEqual(new Uint8Array(), new Uint8Array()), true);
});

test('the built-in verify and proof check route through constantTimeEqual, not ===/!==', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/application/share-password.ts', import.meta.url), 'utf8');
  assert.equal((source.match(/constantTimeEqual\(/g) ?? []).length >= 3, true);
  assert.equal(/diff \|= (?!a\[i\])/.test(source), false, 'no second hand-rolled xor loop');
});

test('needsRehash is consulted after a good verify, but nothing is written unless the host opts in', async () => {
  const calls: string[] = [];
  const hasher = demoHasher('argon2id$', calls);
  const harness = await memoryHarness();
  const deps = { ...harness.deps, passwordHasher: hasher };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  const { token } = await shareArtifact(deps, { id: meta.id, by: 'alex', password: PASSWORD });
  // Make the stored value an older revision of the same format.
  const old = `argon2id$s0$${createHash('sha256').update(`s0:${PASSWORD}`).digest('hex')}`;
  const doc = (await deps.store.get(meta.id))!;
  await deps.store.put({ ...doc, sharePasswordHash: old } as never);

  const unlock = (d: typeof deps) =>
    createArtifactHandler({ deps: d, artifactsHost: 'artifacts.test', frameAncestors: [] })(
      new Request(`https://artifacts.test/s/${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ password: PASSWORD }).toString(),
      }),
    );

  calls.length = 0;
  assert.equal((await unlock(deps)).status, 303);
  assert.ok(calls.includes('needsRehash'), 'the hook ran');
  assert.equal(await storedHash(deps, meta.id), old, 'and nothing was written');

  const seen: SharePasswordStale[] = [];
  const optedIn = {
    ...deps,
    onSharePasswordStale: async (event: SharePasswordStale) => {
      seen.push(event);
      throw new Error('a host failure must not lock the reader out');
    },
  };
  assert.equal((await unlock(optedIn)).status, 303, 'a throwing callback does not change the answer');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.artifactId, meta.id);
  assert.equal(seen[0]!.previous, old);
  assert.match(seen[0]!.replacement, /^argon2id\$s1\$/);
  assert.equal(await verifySharePassword(PASSWORD, seen[0]!.replacement, optedIn), true);

  // A wrong passphrase never reaches the hook.
  seen.length = 0;
  const wrong = await createArtifactHandler({ deps: optedIn, artifactsHost: 'artifacts.test', frameAncestors: [] })(
    new Request(`https://artifacts.test/s/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'wrong wrong' }).toString(),
    }),
  );
  assert.equal(wrong.status, 401);
  assert.equal(seen.length, 0);
});

test('default configuration never reports a stale hash', async () => {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'T', html: PAGE, owner: 'alex' });
  const { token } = await shareArtifact(harness.deps, { id: meta.id, by: 'alex', password: PASSWORD });
  let fired = 0;
  const deps = { ...harness.deps, onSharePasswordStale: () => { fired += 1; } };
  const res = await createArtifactHandler({ deps, artifactsHost: 'artifacts.test', frameAncestors: [] })(
    new Request(`https://artifacts.test/s/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
    }),
  );
  assert.equal(res.status, 303);
  assert.equal(fired, 0);
});

test('share tool responses report passwordProtected and never the hash', async () => {
  const harness = await memoryHarness();
  const deps = { ...harness.deps, passwordHasher: demoHasher() };
  const t = createArtifactTools(deps, { auth: anonymousAuth('alex'), baseUrl: 'https://artifactkit.dev' });
  const created = JSON.parse((await t.call('artifact_publish', { title: 'T', html: PAGE })).content[0]!.text);
  const shared = await t.call('artifact_share', { id: created.id, password: PASSWORD });
  const text = shared.content[0]!.text;
  assert.equal(JSON.parse(text).passwordProtected, true);
  const stored = await storedHash(deps, created.id);
  assert.match(stored, /^argon2id\$/);
  assert.equal(text.includes(stored), false);
  assert.equal(text.includes('argon2id'), false);
  for (const name of ['artifact_get', 'artifact_list']) {
    const out = (await t.call(name, name === 'artifact_get' ? { id: created.id } : {})).content[0]!.text;
    assert.equal(out.includes(stored), false, name);
    assert.equal(out.includes('argon2id'), false, name);
  }
  // Password rules are unchanged: 4 to 128.
  const short = await t.call('artifact_share', { id: created.id, password: 'abc' });
  assert.equal(short.isError, true);
  const long = await t.call('artifact_share', { id: created.id, password: 'x'.repeat(129) });
  assert.equal(long.isError, true);
  assert.equal((await t.call('artifact_share', { id: created.id, password: 'abcd' })).isError, undefined);
});

test('custom verifiers see the same NFKC form the hash was written from', async () => {
  const verbatim: SharePasswordHasher = {
    prefix: 'raw$',
    hash: async (p) => `raw$${p}`,
    verify: async (p, stored) => stored === `raw$${p}`,
  };
  const config = { passwordHasher: verbatim };
  const stored = await hashSharePassword('ＡＢＣＤ', config);
  assert.equal(stored, 'raw$ABCD');
  assert.equal(await verifySharePassword('ＡＢＣＤ', stored, config), true);
  assert.equal(await verifySharePassword('ABCD', stored, config), true);
});

test('when the host persists the rewrite, the unlock proof is keyed by the stored hash', async () => {
  const harness = await memoryHarness();
  const base = { ...harness.deps, passwordHasher: demoHasher() };
  const { meta } = await publishArtifact(base, { title: 'T', html: PAGE, owner: 'alex' });
  const { token } = await shareArtifact(base, { id: meta.id, by: 'alex', password: PASSWORD });
  const old = `argon2id$s0$${createHash('sha256').update(`s0:${PASSWORD}`).digest('hex')}`;
  await base.store.put({ ...(await base.store.get(meta.id))!, sharePasswordHash: old } as never);

  const deps = {
    ...base,
    onSharePasswordStale: async (event: SharePasswordStale) => {
      const current = (await base.store.get(event.artifactId))!;
      if (current.sharePasswordHash === event.previous) await base.store.put({ ...current, sharePasswordHash: event.replacement } as never);
    },
  };
  const handler = createArtifactHandler({ deps, artifactsHost: 'artifacts.test', frameAncestors: [] });
  const res = await handler(new Request(`https://artifacts.test/s/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
  }));
  assert.equal(res.status, 303);
  assert.notEqual(await storedHash(deps, meta.id), old, 'the host rewrote it');
  const followed = await handler(new Request(`https://artifacts.test${res.headers.get('location')}`));
  assert.equal(followed.status, 200, 'the redirect unlocks instead of returning to the form');
});

test('an owner changing the passphrase while a rewrite is in flight does not unlock with the old one', async () => {
  const harness = await memoryHarness();
  const base = { ...harness.deps, passwordHasher: demoHasher() };
  const { meta } = await publishArtifact(base, { title: 'T', html: PAGE, owner: 'alex' });
  const { token } = await shareArtifact(base, { id: meta.id, by: 'alex', password: PASSWORD });
  const old = `argon2id$s0$${createHash('sha256').update(`s0:${PASSWORD}`).digest('hex')}`;
  await base.store.put({ ...(await base.store.get(meta.id))!, sharePasswordHash: old } as never);

  const deps = {
    ...base,
    // The owner sets a new passphrase mid-flight; a correct compare-and-set callback then declines to write.
    onSharePasswordStale: async () => {
      await shareArtifact(base, { id: meta.id, by: 'alex', password: 'a brand new secret' });
    },
  };
  const res = await createArtifactHandler({ deps, artifactsHost: 'artifacts.test', frameAncestors: [] })(
    new Request(`https://artifacts.test/s/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
    }),
  );
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('location'), null);
});
