/**
 * Optional `expiresAt` on named-email grants (ADR 0017, step 1).
 *
 * The rule under test: a grant whose time has been reached grants nothing, in every place a grant is read, and
 * looks like no grant at all. A grant with no `expiresAt` must behave exactly as it did before the field existed.
 */

import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ACCESS, accessFor, isGrantActive, levelFor, normaliseAccess, readAccess, withEmailGrant, type AccessSettings } from '../src/domain/access.ts';
import { getAccessSettings, setAccessSettings } from '../src/application/access.ts';
import { publishArtifact, type Deps } from '../src/application/artifacts.ts';
import { checkCode, requestCode } from '../src/application/verification.ts';
import { grantStoreOverAccess } from '../src/adapters/grants/index.ts';
import { createMemoryMessageSender } from '../src/adapters/message/memory.ts';
import { createMemoryVerificationCodeStore } from '../src/adapters/memory/verification.ts';
import { createApiHandler } from '../src/http/api.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { PAGE, freshSupabaseDb, frozenClock, memoryHarness, supabaseHarness } from './helpers.ts';

const AT = '2026-06-01T12:00:00.000Z';
const NOW = new Date(AT);
const settings = (grants: unknown[], over: Record<string, unknown> = {}): AccessSettings =>
  normaliseAccess({ ...DEFAULT_ACCESS, linkRole: null, ...over, grants });
const base = { owner: 'alex', validLink: true, identity: { verifiedEmail: 'jay@example.test' } };

describe('validation', () => {
  it('accepts an ISO 8601 date-time with a timezone and stores it in UTC', () => {
    const s = settings([{ email: 'jay@example.test', role: 'viewer', expiresAt: '2026-12-31T23:59:59-05:00' }]);
    assert.equal(s.grants[0]?.expiresAt, '2027-01-01T04:59:59.000Z');
    assert.equal(settings([{ email: 'a@b.test', role: 'viewer', expiresAt: '2026-12-31T23:59:59Z' }]).grants[0]?.expiresAt, '2026-12-31T23:59:59.000Z');
    assert.equal(settings([{ email: 'a@b.test', role: 'viewer', expiresAt: '2026-12-31T23:59Z' }]).grants[0]?.expiresAt, '2026-12-31T23:59:00.000Z');
  });
  it('refuses anything that is not a parseable instant with an offset', () => {
    for (const bad of ['tomorrow', '', '2026-12-31', '2026-12-31T10:00:00', '2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '2026-12-31T25:00:00Z', 1767225599000, null, {}, `2026-12-31T23:59:59Z${'0'.repeat(40)}`]) {
      assert.throws(() => settings([{ email: 'a@b.test', role: 'viewer', expiresAt: bad }]), (e: { code?: string }) => e.code === 'invalid', JSON.stringify(bad));
    }
  });
  it('absent means absent: the key is not added, and a stored document reads back unchanged', () => {
    const s = settings([{ email: 'a@b.test', role: 'viewer' }]);
    assert.deepEqual(s.grants, [{ email: 'a@b.test', role: 'viewer' }]);
    assert.equal('expiresAt' in (s.grants[0] as object), false);
    assert.deepEqual(readAccess(s).grants, s.grants);
  });
  it('readAccess keeps expiresAt, and withEmailGrant keeps other grants expiries and can set one', () => {
    const s = settings([{ email: 'keep@b.test', role: 'viewer', expiresAt: '2030-01-01T00:00:00Z' }]);
    assert.equal(readAccess(s).grants[0]?.expiresAt, '2030-01-01T00:00:00.000Z');
    const next = withEmailGrant({ settings: s, email: 'New@b.test', role: 'commenter', expiresAt: '2031-01-01T00:00:00.000Z' });
    assert.equal(next.grants.find((g) => g.email === 'keep@b.test')?.expiresAt, '2030-01-01T00:00:00.000Z');
    assert.equal(next.grants.find((g) => g.email === 'new@b.test')?.expiresAt, '2031-01-01T00:00:00.000Z');
    assert.equal('expiresAt' in (withEmailGrant({ settings: s, email: 'keep@b.test', role: 'viewer' }).grants.find((g) => g.email === 'keep@b.test') as object), false);
  });
});

describe('role resolution', () => {
  const grant = (expiresAt?: string) => settings([{ email: 'jay@example.test', role: 'editor', ...(expiresAt ? { expiresAt } : {}) }]);
  it('no expiresAt behaves as before, with or without a clock', () => {
    assert.equal(levelFor({ ...base, settings: grant() }).level, 'admin');
    assert.equal(levelFor({ ...base, settings: grant(), now: NOW }).level, 'admin');
    assert.equal(accessFor({ ...base, settings: grant(), now: NOW }).edit, true);
  });
  it('a grant before its expiry works; at exactly expiresAt and after it holds nothing', () => {
    const s = grant('2026-06-01T12:00:01Z');
    assert.equal(levelFor({ ...base, settings: s, now: NOW }).level, 'admin');
    assert.equal(levelFor({ ...base, settings: grant(AT), now: new Date('2026-06-01T11:59:59.999Z') }).level, 'admin');
    assert.equal(levelFor({ ...base, settings: grant(AT), now: NOW }).level, null, 'expiresAt <= now is expired');
    assert.equal(levelFor({ ...base, settings: grant(AT), now: new Date('2026-06-01T12:00:00.001Z') }).level, null);
  });
  it('an expired grant is exactly a removed grant, so it leaks nothing a missing one would not', () => {
    const expired = grant('2026-01-01T00:00:00Z');
    const removed = settings([]);
    for (const linkRole of [null, 'viewer', 'commenter'] as const) {
      const a = accessFor({ ...base, settings: { ...expired, linkRole }, now: NOW });
      const b = accessFor({ ...base, settings: { ...removed, linkRole }, now: NOW });
      assert.deepEqual(a, b);
    }
  });
  it('falls back to the link role, not to nothing, when the link still admits the visitor', () => {
    const s = settings([{ email: 'jay@example.test', role: 'editor', expiresAt: '2026-01-01T00:00:00Z' }], { linkRole: 'viewer' });
    assert.deepEqual(accessFor({ ...base, settings: s, now: NOW }), { view: true, comment: false, edit: false, manage: false });
  });
  it('the owner is never affected by grants', () => {
    assert.equal(levelFor({ ...base, identity: { id: 'alex' }, settings: grant('2020-01-01T00:00:00Z'), now: NOW }).level, 'owner');
  });
  it('fails closed: an expiring grant with no clock, or a stored value that is not an instant, grants nothing', () => {
    assert.equal(levelFor({ ...base, settings: grant('2099-01-01T00:00:00Z') }).level, null);
    assert.equal(isGrantActive({ expiresAt: 'garbage' }, NOW), false);
    const corrupt = { ...DEFAULT_ACCESS, linkRole: null, grants: [{ email: 'jay@example.test', role: 'editor', expiresAt: 42 as unknown as string }] } as AccessSettings;
    assert.equal(levelFor({ ...base, settings: readAccess(corrupt), now: NOW }).level, null);
  });
});

describe('every read of a grant honours the clock', () => {
  async function world(grants: unknown[]) {
    const clock = frozenClock(AT);
    const harness = await memoryHarness();
    const sender = createMemoryMessageSender();
    const codes = createMemoryVerificationCodeStore();
    const deps: Deps = { ...harness.deps, codes, sender, runtime: { ...harness.deps.runtime, now: clock.now } };
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
    await setAccessSettings(deps, { id: meta.id, owner: 'alex', settings: settings(grants), expectRev: null });
    return { deps, id: meta.id, clock, sender };
  }
  const entry = { email: 'jay@example.test', role: 'commenter', expiresAt: '2026-06-01T13:00:00Z' };

  it('the emailed-code route: a code issued before expiry stops yielding a role once the grant lapses', async () => {
    const { deps, id, clock, sender } = await world([entry]);
    await requestCode(deps, { id, owner: 'alex', email: 'jay@example.test', transaction: 't', namedOnly: true }, sender);
    const code = String(sender.sent[0]?.data?.code);
    clock.advance(61 * 60 * 1000);
    assert.deepEqual(await checkCode(deps, { id, email: 'jay@example.test', code, namedOnly: true }), { ok: false });
  });
  it('the emailed-code route: still works before expiry, and an unexpiring grant is unchanged', async () => {
    const { deps, id, sender } = await world([entry, { email: 'forever@example.test', role: 'viewer' }]);
    await requestCode(deps, { id, owner: 'alex', email: 'jay@example.test', transaction: 't', namedOnly: true }, sender);
    assert.deepEqual(await checkCode(deps, { id, email: 'jay@example.test', code: String(sender.sent[0]?.data?.code), namedOnly: true }), { ok: true, role: 'commenter' });
    await requestCode(deps, { id, owner: 'alex', email: 'forever@example.test', transaction: 't', namedOnly: true }, sender);
    assert.deepEqual(await checkCode(deps, { id, email: 'forever@example.test', code: String(sender.sent[1]?.data?.code), namedOnly: true }), { ok: true, role: 'viewer' });
  });
  it('the emailed-code route: an expired grant cannot request a code, with the same refusal as an unknown address', async () => {
    const { deps, id, clock, sender } = await world([entry]);
    clock.advance(2 * 60 * 60 * 1000);
    const refusal = (email: string) => requestCode(deps, { id, owner: 'alex', email, transaction: 't', namedOnly: true }, sender).then(() => null, (e: Error) => e.message);
    const expired = await refusal('jay@example.test');
    assert.ok(expired);
    assert.equal(expired, await refusal('nobody@example.test'));
    assert.equal(sender.sent.length, 0);
  });
  it('the grant projection (who has access) omits an expired grant and lists a live one', async () => {
    const { deps, id, clock } = await world([entry, { email: 'forever@example.test', role: 'viewer' }]);
    const emails = async () => {
      const grants = grantStoreOverAccess(deps.access as never, undefined, clock.now);
      return (await grants.list(id)).flatMap((g) => (g.subject.kind === 'email' ? [g.subject.email] : []));
    };
    assert.deepEqual(await emails(), ['jay@example.test', 'forever@example.test']);
    clock.advance(2 * 60 * 60 * 1000);
    assert.deepEqual(await emails(), ['forever@example.test']);
  });
  it('the owner still reads the expired grant in the settings document, so it can be renewed', async () => {
    const { deps, id, clock } = await world([entry]);
    clock.advance(2 * 60 * 60 * 1000);
    assert.equal((await getAccessSettings(deps, id, 'alex')).settings.grants[0]?.expiresAt, '2026-06-01T13:00:00.000Z');
  });
});

describe('http', () => {
  it('PUT refuses an unparseable expiresAt with 400 and round-trips a valid one through GET', async () => {
    const harness = await memoryHarness();
    const handler = createApiHandler({ deps: harness.deps, auth: bearerAuth({ tok: 'alex' }), baseUrl: 'https://artifactkit.dev' });
    const call = (method: string, path: string, body?: unknown) => handler(new Request(`https://artifactkit.dev${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: 'Bearer tok' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const { id } = (await (await call('POST', '/api/artifacts', { title: 'T', html: PAGE })).json()) as { id: string };
    const doc = (expiresAt: unknown) => ({ expectRev: null, settings: { ...DEFAULT_ACCESS, grants: [{ email: 'a@b.test', role: 'viewer', expiresAt }] } });
    assert.equal((await call('PUT', `/api/artifacts/${id}/access`, doc('next tuesday'))).status, 400);
    assert.equal((await call('PUT', `/api/artifacts/${id}/access`, doc('2030-01-01T00:00:00+02:00'))).status, 200);
    const read = (await (await call('GET', `/api/artifacts/${id}/access`)).json()) as { settings: AccessSettings };
    assert.deepEqual(read.settings.grants, [{ email: 'a@b.test', role: 'viewer', expiresAt: '2029-12-31T22:00:00.000Z' }]);
  });
});

// Only the memory and Supabase adapters keep an AccessStore; the filesystem, KV and plain Postgres adapters
// have no access settings at all, so there is nothing of a grant for them to strip.
const accessDeps = {
  memory: async (): Promise<Deps> => (await memoryHarness()).deps,
  supabase: async (): Promise<Deps> => {
    const { client } = await freshSupabaseDb();
    const a = createSupabaseAdapter(client);
    const { deps } = await supabaseHarness();
    return { ...deps, store: a.store, bodies: a.bodies, comments: a.comments, state: a.state, access: a.access };
  },
};

for (const [name, make] of Object.entries(accessDeps)) {
  test(`[${name}] expiresAt round-trips untouched through the access store, next to a grant without one`, async () => {
    const deps = await make();
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
    const written = settings([
      { email: 'a@b.test', role: 'viewer', expiresAt: '2030-05-06T07:08:09.123Z' },
      { email: 'c@d.test', role: 'editor' },
    ]);
    await setAccessSettings(deps, { id: meta.id, owner: 'alex', settings: written, expectRev: null });
    const read = (await getAccessSettings(deps, meta.id, 'alex')).settings;
    assert.deepEqual(read.grants, [
      { email: 'a@b.test', role: 'viewer', expiresAt: '2030-05-06T07:08:09.123Z' },
      { email: 'c@d.test', role: 'editor' },
    ]);
  });
}
