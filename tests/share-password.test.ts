/**
 * The passphrase on a share link (`src/application/share-password.ts`, the gate in `src/http/handler.ts`).
 *
 * The rule under test throughout: a protected link serves the passphrase page, never the artifact,
 * until a proof minted by the right passphrase arrives — and a proof is worth exactly its expiry, the
 * token it was minted for, and the hash that minted it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactHandler } from '../src/http/handler.ts';
import { memoryHarness, PAGE } from './helpers.ts';
import { publishArtifact, shareArtifact, unshareArtifact } from '../src/application/artifacts.ts';
import {
  MIN_PASSWORD_CHARS,
  UNLOCK_TTL_SECONDS,
  checkSharePassword,
  hashSharePassword,
  mintUnlockProof,
  verifySharePassword,
  verifyUnlockProof,
} from '../src/application/share-password.ts';

const PASSWORD = 'correct horse battery';
const NOW = 1_900_000_000;

async function visitor(options: { nowSeconds?: () => number } = {}) {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'Clockwork proposal', html: PAGE, owner: 'sean' });
  const { token } = await shareArtifact(harness.deps, { id: meta.id, by: 'sean', password: PASSWORD });

  const handler = createArtifactHandler({
    deps: harness.deps,
    artifactsHost: 'artifacts.test',
    frameAncestors: [],
    ...(options.nowSeconds ? { nowSeconds: options.nowSeconds } : {}),
  });
  const call = (method: string, path: string, body?: string) =>
    handler(
      new Request(`https://artifacts.test${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }),
      }),
    );
  const stored = (await harness.deps.store.get(meta.id))?.sharePasswordHash ?? '';
  return { call, deps: harness.deps, id: meta.id, token, stored };
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

test('the stored hash accepts its own passphrase and refuses everything else', async () => {
  const stored = await hashSharePassword(PASSWORD);
  assert.match(stored, /^pbkdf2-sha256\$210000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(await verifySharePassword(PASSWORD, stored), true);
  assert.equal(await verifySharePassword(`${PASSWORD}!`, stored), false);
  assert.equal(await verifySharePassword('', stored), false);
  for (const junk of ['', 'pbkdf2-sha256$', 'scrypt$16384$8$1$abc$def', stored.slice(0, -4), 'pbkdf2-sha256$0$aa$bb', 'pbkdf2-sha256$99999999$aa$bb']) {
    assert.equal(await verifySharePassword(PASSWORD, junk), false, junk);
  }
  // A fresh salt every time, so one stored value never confirms another.
  assert.notEqual(await hashSharePassword(PASSWORD), await hashSharePassword(PASSWORD));
});

test('a proof names one token, one hash and one expiry', async () => {
  const stored = await hashSharePassword(PASSWORD);
  const token = 't'.repeat(43);
  const proof = await mintUnlockProof(stored, token, NOW + 60);
  assert.equal(await verifyUnlockProof(stored, token, proof, NOW), true);
  assert.equal(await verifyUnlockProof(stored, 'u'.repeat(43), proof, NOW), false);
  assert.equal(await verifyUnlockProof(await hashSharePassword('another password'), token, proof, NOW), false);
  assert.equal(await verifyUnlockProof(stored, token, proof, NOW + 60), false);
  for (const bad of [null, '', 'x', `${NOW + 60}`, `${proof.slice(0, -2)}AA`, proof.replace(/^\d+/, '999999999999')]) {
    assert.equal(await verifyUnlockProof(stored, token, bad, NOW), false, String(bad));
  }
});

test('the passphrase rule is 4-128 characters and says why it refused', () => {
  assert.deepEqual(checkSharePassword('1234'), { ok: true, value: '1234' });
  assert.equal(MIN_PASSWORD_CHARS, 4);
  // A short shared word is the intended case, not a weakness to be corrected.
  assert.deepEqual(checkSharePassword('jay'), { ok: false, message: 'password must be at least 4 characters' });
  assert.equal(checkSharePassword('x'.repeat(129)).ok, false);
  assert.equal(checkSharePassword(1234).ok, false);
  assert.equal(checkSharePassword('long enough\u0007').ok, false);
});

test('sharing with a passphrase stores a hash, never the passphrase, and clearing it is explicit', async () => {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'T', html: PAGE, owner: 'sean' });

  const shared = await shareArtifact(harness.deps, { id: meta.id, by: 'sean', password: PASSWORD });
  assert.equal(shared.passwordProtected, true);
  const stored = (await harness.deps.store.get(meta.id))?.sharePasswordHash ?? '';
  assert.ok(stored.startsWith('pbkdf2-sha256$'));
  assert.ok(!stored.includes(PASSWORD), 'the passphrase itself must never be stored');

  // Sharing again without a password leaves it alone; the same link comes back.
  const again = await shareArtifact(harness.deps, { id: meta.id, by: 'sean' });
  assert.equal(again.token, shared.token);
  assert.equal(again.passwordProtected, true);

  // Rotating carries it: rotating kills a leaked link, it does not unlock the artifact.
  const rotated = await shareArtifact(harness.deps, { id: meta.id, by: 'sean', rotate: true });
  assert.notEqual(rotated.token, shared.token);
  assert.equal(rotated.passwordProtected, true);

  const cleared = await shareArtifact(harness.deps, { id: meta.id, by: 'sean', password: '' });
  assert.equal(cleared.passwordProtected, false);

  // Unsharing drops it too, so a later re-share is a bare link again.
  await shareArtifact(harness.deps, { id: meta.id, by: 'sean', password: PASSWORD });
  await unshareArtifact(harness.deps, { id: meta.id, by: 'sean' });
  const reshared = await shareArtifact(harness.deps, { id: meta.id, by: 'sean' });
  assert.equal(reshared.passwordProtected, false);
});

test('a refused passphrase never mints a token', async () => {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'T', html: PAGE, owner: 'sean' });
  await assert.rejects(
    () => shareArtifact(harness.deps, { id: meta.id, by: 'sean', password: 'abc' }),
    /at least 4/,
  );
  assert.equal((await harness.deps.store.get(meta.id))?.shareToken, null);
});

test('the link serves a password page instead of the artifact — no cookie, no artifact bytes', async () => {
  const { call, token } = await visitor();
  const res = await call('GET', `/s/${token}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(!html.includes('Hello'), 'the artifact body must not be served');
  assert.match(html, /Clockwork proposal/);
  assert.match(html, /<form method="post"/);
  assert.match(html, /name="password"/);
  assert.match(res.headers.get('Content-Security-Policy') ?? '', /form-action 'self'/);
  assert.match(res.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(res.headers.get('Set-Cookie'), null);
});

test('a wrong passphrase re-renders with 401 and serves nothing; the right one 303s to a proof', async () => {
  const { call, token } = await visitor();

  const wrong = await call('POST', `/s/${token}`, form({ password: 'not the password' }));
  assert.equal(wrong.status, 401);
  const wrongHtml = await wrong.text();
  assert.match(wrongHtml, /did not match/);
  assert.ok(!wrongHtml.includes('Hello'));

  const right = await call('POST', `/s/${token}`, form({ password: PASSWORD }));
  assert.equal(right.status, 303);
  assert.equal(right.headers.get('Set-Cookie'), null, 'the proof is in the URL, not a cookie');
  const location = right.headers.get('Location') ?? '';
  assert.ok(location.startsWith(`/s/${token}?k=`), location);

  const served = await call('GET', location);
  assert.equal(served.status, 200);
  const html = await served.text();
  assert.ok(html.includes('Hello'), 'the artifact is served once the proof checks out');
  assert.equal(served.headers.get('Cache-Control'), 'private, no-store', 'a proof in the URL must never be shared-cached');
});

test('repeat guesses are throttled before the KDF runs, not free attempts', async () => {
  const { call, token } = await visitor();
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await call('POST', `/s/${token}`, form({ password: `guess-${i}` }))).status, 401);
  }
  // The eleventh attempt is refused even with the RIGHT passphrase: the budget is spent, and a
  // correct guess from the same address would otherwise be indistinguishable from success.
  const blocked = await call('POST', `/s/${token}`, form({ password: PASSWORD }));
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
  assert.ok(!(await blocked.text()).includes('Hello'));
});

test('a proof expires, and a revoked link 404s before any page is rendered', async () => {
  let clock = NOW;
  const { call, deps, id, token, stored } = await visitor({ nowSeconds: () => clock });

  const proof = await mintUnlockProof(stored, token, NOW + UNLOCK_TTL_SECONDS);
  assert.equal((await call('GET', `/s/${token}?k=${proof}`)).status, 200);

  clock = NOW + UNLOCK_TTL_SECONDS;
  const expired = await call('GET', `/s/${token}?k=${proof}`);
  assert.equal(expired.status, 200);
  assert.ok(!(await expired.text()).includes('Hello'), 'an expired proof gets the page again');

  await unshareArtifact(deps, { id, by: 'sean' });
  assert.equal((await call('GET', `/s/${token}`)).status, 404);
});

test('a bare share link still refuses POST, and serves the artifact as before', async () => {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'Plain', html: PAGE, owner: 'sean' });
  const { token } = await shareArtifact(harness.deps, { id: meta.id, by: 'sean' });
  const handler = createArtifactHandler({ deps: harness.deps, artifactsHost: 'artifacts.test', frameAncestors: [] });
  const call = (method: string, path: string, body?: string) =>
    handler(new Request(`https://artifacts.test${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }),
    }));

  assert.equal((await call('POST', `/s/${token}`, form({ password: PASSWORD }))).status, 405);
  const served = await call('GET', `/s/${token}`);
  assert.equal(served.status, 200);
  assert.ok((await served.text()).includes('Hello'));
});