/**
 * Adversarial cases for the share passphrase (`src/application/share-password.ts`, `src/http/handler.ts`).
 *
 * These are written as attacks, not as documentation: each one is an attempt to read a protected
 * artifact without the secret, or to keep an old unlock alive past the moment it should die. They all
 * have to fail. Kept separate from `share-password.test.ts` so the happy path stays readable and this
 * file can grow as new attack shapes occur to someone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactHandler } from '../src/http/handler.ts';
import { memoryHarness, PAGE } from './helpers.ts';
import { publishArtifact, shareArtifact, unshareArtifact } from '../src/application/artifacts.ts';
import { createMemoryLeadStore } from '../src/adapters/memory/lead.ts';
import { mintUnlockProof, hashSharePassword, verifyUnlockProof } from '../src/application/share-password.ts';

const PASSWORD = 'clockwork';
const NOW = 1_900_000_000;
const DAY = 24 * 60 * 60;

async function host(options: { gate?: boolean; nowSeconds?: () => number } = {}) {
  const harness = await memoryHarness();
  const leads = createMemoryLeadStore();
  const deps = { ...harness.deps };
  const handler = createArtifactHandler({
    deps,
    artifactsHost: 'artifacts.test',
    frameAncestors: [],
    nowSeconds: options.nowSeconds ?? (() => NOW),
    ...(options.gate ? { gate: { enabled: true, leads } } : {}),
  });
  const call = (method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
    handler(
      new Request(`https://artifacts.test${path}`, {
        method,
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }), ...headers },
        ...(body === undefined ? {} : { body }),
      }),
    );
  const form = (password: string) => new URLSearchParams({ password }).toString();

  /** Publish, share and protect in one step; returns the pieces an attacker would want. */
  const protectedArtifact = async (password = PASSWORD) => {
    const { meta } = await publishArtifact(deps, { title: 'Clockwork proposal', html: PAGE, owner: 'sean' });
    const shared = await shareArtifact(deps, { id: meta.id, by: 'sean', password });
    const hash = (await deps.store.get(meta.id))!.sharePasswordHash as string;
    return { id: meta.id, token: shared.token, hash };
  };

  return { call, form, deps, protectedArtifact, leads };
}

const leaks = async (response: Response) => (await response.text()).includes('Hello');

test('a proof for one link is worthless on another', async () => {
  const { call, protectedArtifact } = await host();
  const a = await protectedArtifact();
  const b = await protectedArtifact();

  const proofA = await mintUnlockProof(a.hash, a.token, NOW + 600);
  // Same passphrase on both links, so only the token binding stands between them.
  assert.equal(await leaks(await call('GET', `/s/${b.token}?k=${proofA}`)), false);
  assert.equal(await leaks(await call('GET', `/s/${a.token}?k=${proofA}`)), true);

  // Proof text pasted onto the other link's path, and a proof whose MAC was computed over the other
  // token, are both refused the same way — with the page, not an error that reveals which.
  const swapped = await call('GET', `/s/${b.token}?k=${proofA}`);
  assert.equal(swapped.status, 200);
  assert.match(await swapped.text(), /name="password"/);
});

test('changing the passphrase kills every unlock already handed out', async () => {
  const { call, form, deps, protectedArtifact } = await host();
  const { id, token } = await protectedArtifact();

  const unlocked = await call('POST', `/s/${token}`, form(PASSWORD));
  const location = unlocked.headers.get('Location') ?? '';
  assert.equal(await leaks(await call('GET', location)), true);

  await shareArtifact(deps, { id, by: 'sean', password: 'something else entirely' });
  assert.equal(await leaks(await call('GET', location)), false, 'the old proof must not survive a rotation of the secret');
});

test('rotating the link leaves the old proof with nothing to open', async () => {
  const { call, form, deps, protectedArtifact } = await host();
  const { id, token } = await protectedArtifact();
  const location = (await call('POST', `/s/${token}`, form(PASSWORD))).headers.get('Location') ?? '';

  const rotated = await shareArtifact(deps, { id, by: 'sean', rotate: true });
  assert.notEqual(rotated.token, token);
  assert.equal((await call('GET', location)).status, 404, 'the old link is gone');
  assert.equal((await call('GET', `/s/${rotated.token}?k=${location.split('k=')[1]}`)).status, 200);
  assert.equal(await leaks(await call('GET', `/s/${rotated.token}?k=${location.split('k=')[1]}`)), false, 'and the old proof opens nothing');
});

test('unsharing closes the link before any proof is considered', async () => {
  const { call, form, deps, protectedArtifact } = await host();
  const { id, token } = await protectedArtifact();
  const location = (await call('POST', `/s/${token}`, form(PASSWORD))).headers.get('Location') ?? '';

  await unshareArtifact(deps, { id, by: 'sean' });
  assert.equal((await call('GET', location)).status, 404);
  assert.equal((await call('GET', `/s/${token}`)).status, 404);
});

test('an email-gate pass is not a passphrase unlock', async () => {
  const { call, form, protectedArtifact, leads } = await host({ gate: true });
  const { id, token } = await protectedArtifact();

  // The gate's own form must not open a protected share: it is asked after the passphrase, and a
  // submitted address buys nothing while the secret is unproven — not even a stored lead.
  const gateAttempt = await call('POST', `/s/${token}`, new URLSearchParams({ email: 'jay@example.test' }).toString());
  assert.equal(await leaks(gateAttempt), false);
  assert.equal(await leads.count(id), 0, 'no lead is captured behind an unproven passphrase');

  // Nor does a gate pass make the next GET skip the passphrase page.
  const withGateCookie = await call('GET', `/s/${token}`, undefined, { cookie: '__Host-akg=anything.at.all' });
  assert.equal(withGateCookie.status, 200);
  const withCookieText = await withGateCookie.text();
  assert.ok(!withCookieText.includes('Hello'), 'no artifact behind a gate cookie alone');
  assert.match(withCookieText, /name="password"/);

  const correct = await call('POST', `/s/${token}`, form(PASSWORD));
  assert.equal(correct.status, 303);
});

test('HEAD reveals headers only, never the artifact or the secret', async () => {
  const { call, protectedArtifact } = await host();
  const { token, hash } = await protectedArtifact();

  const head = await call('HEAD', `/s/${token}`);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('Set-Cookie'), null);

  const unlocked = await call('HEAD', `/s/${token}?k=${await mintUnlockProof(hash, token, NOW + 60)}`);
  assert.equal(await unlocked.text(), '', 'HEAD never carries a body, unlocked or not');
});

test('a proof expires at the boundary, not a second after it', async () => {
  const hash = await hashSharePassword(PASSWORD);
  const token = 't'.repeat(43);
  const proof = await mintUnlockProof(hash, token, NOW);
  assert.equal(await verifyUnlockProof(hash, token, proof, NOW), false, 'exp == now is already expired');
  assert.equal(await verifyUnlockProof(hash, token, await mintUnlockProof(hash, token, NOW + 1), NOW), true);
  // A proof can never be minted for the past and accepted, and a far-future one is bounded by the TTL
  // the server itself stamps (the caller cannot choose `exp`).
  assert.equal(await verifyUnlockProof(hash, token, proof, NOW - 1), true, 'a proof minted for NOW is live at NOW-1');
});

test('nothing on the way in or out carries the passphrase', async () => {
  const { call, form, protectedArtifact } = await host();
  const { token } = await protectedArtifact();

  const wrong = await call('POST', `/s/${token}`, form('not-the-password'));
  const wrongText = await wrong.text();
  assert.ok(!wrongText.includes('not-the-password'));

  const right = await call('POST', `/s/${token}`, form(PASSWORD));
  const location = right.headers.get('Location') ?? '';
  assert.ok(!location.includes(PASSWORD), 'the 303 never carries the secret');
  const unlockedText = await (await call('GET', location)).text();
  assert.ok(!unlockedText.includes(PASSWORD));
});

test('a day-old unlock is refused even when the link is untouched', async () => {
  let clock = NOW;
  const { call, form, protectedArtifact } = await host({ nowSeconds: () => clock });
  const { token } = await protectedArtifact();
  const location = (await call('POST', `/s/${token}`, form(PASSWORD))).headers.get('Location') ?? '';

  clock = NOW + DAY;
  assert.equal(await leaks(await call('GET', location)), false);
});