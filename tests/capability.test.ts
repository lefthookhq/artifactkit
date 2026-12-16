/**
 * The capability foundation (ADR 0007): levels, grants, the registry's three declaration gestures,
 * and that publish/update carry them through every store that can keep them.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { atLeast, levelRank, narrowLevel } from '../src/domain/level/level.ts';
import { assertGrant, levelFor, type Grant } from '../src/domain/grant/grant.ts';
import { CONTRACT, mergeDeclaration, validateCapabilities, assertServed, listCapabilities, EMPTY_DECLARATION } from '../src/domain/capability/registry.ts';
import { NEVER_PUBLIC, privateCapabilities } from '../src/domain/capability/visibility.ts';
import { publishArtifact, updateArtifact, getArtifact } from '../src/application/artifacts.ts';
import { TEST_SCHEMA, fsHarness, kvHarness, memoryHarness, pgliteHarness, supabaseHarness, PAGE } from './helpers.ts';

const grant = (subject: Grant['subject'], level: Grant['level']): Grant => ({
  artifactId: 'art_x',
  subject,
  level,
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'owner',
});

describe('levels', () => {
  it('orders view < interact < admin < owner', () => {
    assert.ok(levelRank('view') < levelRank('interact'));
    assert.ok(levelRank('interact') < levelRank('admin'));
    assert.ok(levelRank('admin') < levelRank('owner'));
    assert.equal(atLeast('admin', 'interact'), true);
    assert.equal(atLeast('view', 'interact'), false);
  });

  it('as_level narrows and never raises', () => {
    assert.equal(narrowLevel('owner', 'interact'), 'interact');
    assert.equal(narrowLevel('view', 'owner'), 'view');
    assert.equal(narrowLevel('admin', undefined), 'admin');
  });
});

describe('levelFor', () => {
  const alice = { id: 'alice', guest: false, email: 'Alice@Example.com' };
  const bob = { id: 'bob', guest: true };

  it('the owner is owner; with no grants nobody else has access (today\'s single-owner deployment)', () => {
    assert.equal(levelFor({ owner: 'alex', principal: { id: 'alex', guest: false }, viaLink: false, grants: [] }), 'owner');
    assert.equal(levelFor({ owner: 'alex', principal: alice, viaLink: false, grants: [] }), null);
    assert.equal(levelFor({ owner: 'alex', principal: null, viaLink: false, grants: [] }), null);
  });

  it('a link alone gives view; an anonymous visitor never rises above it even if the link was raised', () => {
    assert.equal(levelFor({ owner: 'alex', principal: null, viaLink: true, grants: [] }), 'view');
    const raised = [grant({ kind: 'link' }, 'interact')];
    assert.equal(levelFor({ owner: 'alex', principal: null, viaLink: true, grants: raised }), 'view');
    assert.equal(levelFor({ owner: 'alex', principal: bob, viaLink: true, grants: raised }), 'interact');
  });

  it('takes the highest of principal and email grants, and matches email case-insensitively', () => {
    const grants = [grant({ kind: 'principal', id: 'alice' }, 'interact'), grant({ kind: 'email', email: 'alice@example.com' }, 'admin')];
    assert.equal(levelFor({ owner: 'alex', principal: alice, viaLink: false, grants }), 'admin');
  });

  it('refuses a grant of owner', () => {
    assert.throws(() => assertGrant(grant({ kind: 'principal', id: 'x' }, 'owner')), /only the artifact itself is owner/);
  });
});

describe('capability declaration', () => {
  it('canonicalises the former name: self is stored as artifact', () => {
    assert.deepEqual(validateCapabilities({ self: {} }), { artifact: {} });
  });

  it('refuses an unknown name with a suggestion an agent can act on', () => {
    assert.throws(() => validateCapabilities({ dbb: {} }), /Unknown capability "dbb"\. Did you mean "db"\?.*serves: user, db, artifact/);
  });

  it('refuses a planned capability instead of letting the page silently get null', () => {
    // Every capability in the contract is served now, so the refusal is tested on a synthetic descriptor.
    assert.throws(() => assertServed('future', { status: 'planned' }), /does not serve it yet/);
    assert.doesNotThrow(() => assertServed('db', { status: 'served' }));
  });

  it('serves every capability in the contract: assets, files, room, sample, mcp and dictation included', () => {
    const byName = new Map(listCapabilities().map((d) => [d.name, d]));
    for (const name of ['assets', 'files', 'room', 'sample', 'mcp', 'dictation']) assert.equal(byName.get(name)?.status, 'served', name);
    assert.deepEqual(listCapabilities().filter((d) => d.status === 'planned'), []);
    for (const name of ['assets', 'files', 'room', 'sample', 'mcp', 'dictation']) assert.doesNotThrow(() => validateCapabilities({ [name]: name === 'files' ? { source: 'docs' } : name === 'mcp' ? { servers: [{ server: 'S', tools: ['t'] }] } : {} }), name);
  });

  it('one never-public list: assets, files, mcp and sample, and nothing else', () => {
    const blocked = listCapabilities().filter((d) => d.neverPublic).map((d) => d.name).sort();
    assert.deepEqual(blocked, ['assets', 'files', 'mcp', 'sample']);
    assert.deepEqual([...NEVER_PUBLIC].sort(), blocked);
    assert.deepEqual(privateCapabilities({ db: {}, room: {}, dictation: {}, mcp: {}, assets: {} }), ['mcp', 'assets']);
  });

  it('refuses bad config in words that name the fix', () => {
    assert.throws(() => validateCapabilities({ user: { scopes: ['phone'] } }), /scopes are profile, email/);
    assert.throws(() => validateCapabilities({ db: { rules: [{ path: 'votes/{self}', write: 'interact' }, { path: 'votes', read: 'view' }] } }), /must set BOTH read and write/);
    assert.throws(() => validateCapabilities({ db: { rules: [{ path: '', read: 'admin', write: 'view' }] } }), /writing implies reading/);
    assert.throws(() => validateCapabilities({ db: { rules: [{ path: 'a/{self}/b', write: 'interact' }] } }), /\{self\} must be the last segment/);
    assert.throws(() => validateCapabilities({ downloads: { x: 1 } }), /takes no options/);
    assert.throws(() => validateCapabilities({ self: {}, artifact: {} }), /same capability/);
  });

  it('three gestures: omit carries forward, {} clears, non-empty is the full set', () => {
    const stored = mergeDeclaration(EMPTY_DECLARATION, { capabilities: { db: {}, user: {} }, contract: 'latest' });
    assert.equal(stored.contract, CONTRACT);
    assert.deepEqual(Object.keys(mergeDeclaration(stored, {}).capabilities).sort(), ['db', 'user']);
    assert.deepEqual(mergeDeclaration(stored, { capabilities: {} }).capabilities, {});
    assert.deepEqual(Object.keys(mergeDeclaration(stored, { capabilities: { user: {} } }).capabilities), ['user']);
    assert.throws(() => mergeDeclaration(stored, { contract: 'claude-9.9.9' }), /Unknown contract/);
  });
});

for (const [name, make] of [
  ['memory', memoryHarness],
  ['fs', fsHarness],
  ['cloudflare-kv', kvHarness],
  ['postgres (pglite)', () => pgliteHarness()],
  ['postgres (pglite, own schema)', () => pgliteHarness(TEST_SCHEMA)],
  ['supabase', supabaseHarness],
] as const) {
  describe(`[${name}] capabilities through publish and update`, () => {
    it('stores the declaration and pins the contract', async () => {
      const { deps } = await make();
      const { meta } = await publishArtifact(deps, { title: 'Q', html: PAGE, owner: 'alex', capabilities: { self: {}, db: { rules: [{ path: '', write: 'admin' }] } } });
      const read = (await getArtifact(deps, meta.id)).meta;
      assert.deepEqual(Object.keys(read.capabilities ?? {}).sort(), ['artifact', 'db']);
      assert.equal(read.contract, CONTRACT);
    });

    it('a page that declares nothing keeps the exact metadata shape it always had', async () => {
      const { deps } = await make();
      const { meta } = await publishArtifact(deps, { title: 'Plain', html: PAGE, owner: 'alex' });
      const read = (await getArtifact(deps, meta.id)).meta;
      assert.equal('capabilities' in read, false);
      assert.equal('contract' in read, false);
    });

    it('update: omit keeps, {} clears, non-empty replaces', async () => {
      const { deps } = await make();
      const { meta } = await publishArtifact(deps, { title: 'Q', html: PAGE, owner: 'alex', capabilities: { db: {}, user: {} } });
      const kept = await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, title: 'Q2' });
      assert.deepEqual(Object.keys(kept.capabilities ?? {}).sort(), ['db', 'user']);
      assert.equal(kept.version, 1, 'a title alone is a metadata-only change');
      const replaced = await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, capabilities: { user: {} } });
      assert.deepEqual(Object.keys(replaced.capabilities ?? {}), ['user']);
      const cleared = await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 2, capabilities: {} });
      assert.deepEqual(cleared.capabilities, {});
    });

    it('refuses an unknown capability without creating anything', async () => {
      const { deps } = await make();
      await assert.rejects(publishArtifact(deps, { title: 'Q', html: PAGE, owner: 'alex', capabilities: { dbb: {} } }), /Unknown capability/);
    });
  });
}

describe('a store that cannot keep the declaration says so', () => {
  it('a store that declares keepsRuntimeDeclaration false is refused instead of dropping the declaration', async () => {
    // Postgres and Supabase now keep it; a third-party adapter that does not still gets the refusal.
    const { deps } = await memoryHarness();
    const forgetful = { ...deps, store: { ...deps.store, capabilities: { ...deps.store.capabilities, keepsRuntimeDeclaration: false } } };
    await assert.rejects(
      publishArtifact(forgetful, { title: 'Q', html: PAGE, owner: 'alex', capabilities: { db: {} } }),
      (error: { code?: string; message?: string }) => error.code === 'unsupported' && /does not keep runtime capabilities/.test(error.message ?? ''),
    );
    // And a plain page is untouched.
    const { meta } = await publishArtifact(forgetful, { title: 'Plain', html: PAGE, owner: 'alex' });
    assert.equal(meta.version, 1);
  });
});
