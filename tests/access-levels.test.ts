/**
 * ADR 0006: collaboration access roles mapped onto capability levels.
 *
 * Three layers, each with an oracle written independently of the code under test:
 *  1. the pure mapping (`levelFor`, `accessFor`) over the whole input space, including a frozen copy of
 *     PR #20's `accessFor` as the regression oracle for the four booleans;
 *  2. the use cases (`setAccessSettings` refuses a link above viewer where nobody can be identified;
 *     unknown stored roles read as viewer) and the `GrantStore` projection;
 *  3. the capability service end to end: roles x identity x link validity x each capability's minimum level.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCESS_ROLES, DEFAULT_ACCESS, accessFor, levelFor, levelOfRole, normaliseAccess, readAccess, type AccessRole, type AccessSettings } from '../src/domain/access.ts';
import type { Level } from '../src/domain/level/level.ts';
import { getAccessSettings, setAccessSettings } from '../src/application/access.ts';
import { publishArtifact, shareArtifact, type Deps } from '../src/application/artifacts.ts';
import { createCapabilityService } from '../src/application/capabilities/service.ts';
import { grantStoreOverAccess } from '../src/adapters/grants/index.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createMemoryDirectory } from '../src/adapters/memory/directory.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import type { Principal } from '../src/domain/principal.ts';
import { createApiHandler } from '../src/http/api.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { PAGE_HTML, runtimeDeps } from './runtime-harness.ts';

/* ── 1. the pure mapping ─────────────────────────────────────────────────── */

/** PR #20's `accessFor`, copied verbatim. If `accessFor` ever disagrees with it for the three original roles, behaviour changed. */
function accessForPr20(input: { owner: string; validLink: boolean; identity: { id?: string; verifiedEmail?: string }; settings: AccessSettings }) {
  if (input.identity.id === input.owner) return { view: true, comment: true, edit: true, manage: true };
  const denied = { view: false, comment: false, edit: false, manage: false };
  if (!input.validLink) return denied;
  const email = input.identity.verifiedEmail?.toLowerCase();
  if (input.settings.requireVerifiedEmail && !email) return denied;
  const ranks = { viewer: 1, commenter: 2, editor: 3 } as const;
  const grant = email ? input.settings.grants.find((g) => g.email === email)?.role : undefined;
  const link = input.settings.linkRole;
  const rank = Math.max(link ? ranks[link as keyof typeof ranks] : 0, grant ? ranks[grant as keyof typeof ranks] : 0);
  const view = rank > 0;
  return { view, comment: view && Boolean(email) && (rank >= 2 || input.settings.verifiedEmailComments), edit: view && Boolean(email) && rank >= 3, manage: false };
}

const ORIGINAL_ROLES: readonly (AccessRole | null)[] = [null, 'viewer', 'commenter', 'editor'];
const IDENTITIES = [{}, { id: 'someone' }, { verifiedEmail: 'friend@example.com' }, { id: 'someone', verifiedEmail: 'Friend@Example.com' }, { id: 'owner' }, { id: 'owner', verifiedEmail: 'friend@example.com' }];
const bools = [false, true] as const;

test('regression: accessFor still answers exactly what PR #20 answered, for every original role, identity, link validity and flag', () => {
  let checked = 0;
  for (const linkRole of ORIGINAL_ROLES) for (const grantRole of [undefined, ...ORIGINAL_ROLES.filter((r): r is AccessRole => r !== null)])
    for (const verifiedEmailComments of bools) for (const requireVerifiedEmail of bools) for (const validLink of bools) for (const identity of IDENTITIES) {
      const settings: AccessSettings = { linkRole, verifiedEmailComments, requireVerifiedEmail, captureLeads: false, grants: grantRole ? [{ email: 'friend@example.com', role: grantRole }] : [] };
      const input = { owner: 'owner', validLink, identity, settings };
      assert.deepEqual(accessFor(input), accessForPr20(input), JSON.stringify(input));
      checked++;
    }
  assert.equal(checked, 768);
});

test('accessFor keeps its four-boolean shape (no level key leaks into existing callers)', () => {
  assert.deepEqual(Object.keys(accessFor({ owner: 'o', validLink: true, identity: {}, settings: DEFAULT_ACCESS })).sort(), ['comment', 'edit', 'manage', 'view']);
});

test('the role table: viewer and commenter hold view, contributor interact, editor admin; comment is the orthogonal permission', () => {
  assert.deepEqual(ACCESS_ROLES.map(levelOfRole), ['view', 'view', 'interact', 'admin']);
  const verified = { id: 'v', verifiedEmail: 'v@example.com' };
  const at = (linkRole: AccessRole, verifiedEmailComments = false) => levelFor({ owner: 'o', validLink: true, identity: verified, settings: { ...DEFAULT_ACCESS, linkRole, verifiedEmailComments } });
  assert.deepEqual(at('viewer'), { level: 'view', comment: false });
  assert.deepEqual(at('viewer', true), { level: 'view', comment: true });
  assert.deepEqual(at('commenter'), { level: 'view', comment: true });
  assert.deepEqual(at('contributor'), { level: 'interact', comment: true });
  assert.deepEqual(at('editor'), { level: 'admin', comment: true });
  assert.deepEqual(levelFor({ owner: 'o', validLink: false, identity: { id: 'o' }, settings: DEFAULT_ACCESS }), { level: 'owner', comment: true }, 'the owner needs neither link nor settings');
});

test('the link role is a cap: anonymous or unverified visitors hold at most view whatever the link says', () => {
  for (const linkRole of ACCESS_ROLES) for (const identity of [{}, { id: 'signed-in-unverified' }]) {
    const settings = { ...DEFAULT_ACCESS, linkRole, verifiedEmailComments: true };
    assert.deepEqual(levelFor({ owner: 'o', validLink: true, identity, settings }), { level: 'view', comment: false }, `${linkRole} ${JSON.stringify(identity)}`);
  }
});

test('highest wins: the effective level is the maximum of the capped link and the grant, never a sum', () => {
  const friend = { id: 'f', verifiedEmail: 'friend@example.com' };
  const settings = (linkRole: AccessRole | null, grant: AccessRole): AccessSettings => ({ ...DEFAULT_ACCESS, linkRole, grants: [{ email: 'friend@example.com', role: grant }] });
  const level = (s: AccessSettings, who = friend) => levelFor({ owner: 'o', validLink: true, identity: who, settings: s }).level;
  assert.equal(level(settings('editor', 'viewer')), 'admin');
  assert.equal(level(settings('viewer', 'contributor')), 'interact');
  assert.equal(level(settings(null, 'commenter')), 'view');
  assert.equal(level(settings(null, 'editor'), { id: 'x', verifiedEmail: 'other@example.com' } as never), null, 'a grant belongs to its address');
  assert.equal(level(settings('commenter', 'contributor'), { id: 'x' } as never), 'view', 'an unverified claim of the address earns nothing');
});

test('requireVerifiedEmail is a gate that denies everything below a verified email', () => {
  const settings = { ...DEFAULT_ACCESS, linkRole: 'editor' as const, requireVerifiedEmail: true };
  assert.deepEqual(levelFor({ owner: 'o', validLink: true, identity: { id: 'x' }, settings }), { level: null, comment: false });
  assert.equal(levelFor({ owner: 'o', validLink: true, identity: { id: 'x', verifiedEmail: 'x@example.com' }, settings }).level, 'admin');
});

test('contributor is additive: accepted on write, stored as plain json, unknown roles still refused', () => {
  const settings = normaliseAccess({ ...DEFAULT_ACCESS, linkRole: 'contributor', grants: [{ email: 'A@Example.com', role: 'contributor' }] });
  assert.equal(settings.linkRole, 'contributor');
  assert.deepEqual(settings.grants, [{ email: 'a@example.com', role: 'contributor' }]);
  assert.deepEqual(normaliseAccess(JSON.parse(JSON.stringify(settings))), settings, 'nothing but jsonb is needed');
  assert.throws(() => normaliseAccess({ ...DEFAULT_ACCESS, linkRole: 'superuser' }), /contributor/);
  assert.throws(() => normaliseAccess({ ...DEFAULT_ACCESS, grants: [{ email: 'a@example.com', role: 'owner' }] }));
});

test('a stored role this build does not know reads as viewer (fail closed) and is still refused on write', () => {
  const stored = { ...DEFAULT_ACCESS, linkRole: 'superuser', grants: [{ email: 'friend@example.com', role: 'owner' }] } as unknown as AccessSettings;
  const read = readAccess(stored);
  assert.equal(read.linkRole, 'viewer');
  assert.deepEqual(read.grants, [{ email: 'friend@example.com', role: 'viewer' }]);
  // Even handed the raw document, the level function grants no more than view.
  const decision = levelFor({ owner: 'o', validLink: true, identity: { id: 'f', verifiedEmail: 'friend@example.com' }, settings: stored });
  assert.deepEqual(decision, { level: 'view', comment: false });
  assert.throws(() => normaliseAccess(stored));
});

/* ── 2. the use cases and the projection ─────────────────────────────────── */

const PAGE = '<!doctype html><html><head><title>T</title></head><body>hello</body></html>';
const runtime = () => nodeRuntime({ secret: 'test-secret-value-0123456789' });

test('setAccessSettings refuses a link above viewer where visitors cannot be identified, and says what to do', async () => {
  const adapter = createMemoryAdapter();
  const deps: Deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, access: adapter.access, runtime: runtime() };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'owner' });

  const before = await getAccessSettings(deps, meta.id, 'owner');
  assert.equal(before.canIdentifyVisitors, false);
  for (const linkRole of ['commenter', 'contributor', 'editor'] as const) {
    await assert.rejects(setAccessSettings(deps, { id: meta.id, owner: 'owner', settings: { ...DEFAULT_ACCESS, linkRole }, expectRev: null }), (error: { code?: string; message: string }) =>
      error.code === 'invalid' && error.message.includes(linkRole) && /PrincipalDirectory/.test(error.message));
  }
  // What still has meaning stays savable: view-only links and named emails.
  await setAccessSettings(deps, { id: meta.id, owner: 'owner', settings: { ...DEFAULT_ACCESS, linkRole: null, grants: [{ email: 'a@example.com', role: 'contributor' }] }, expectRev: null });

  const withDirectory: Deps = { ...deps, caps: { directory: createMemoryDirectory({ people: [] }) } };
  assert.equal((await getAccessSettings(withDirectory, meta.id, 'owner')).canIdentifyVisitors, true);
  await setAccessSettings(withDirectory, { id: meta.id, owner: 'owner', settings: { ...DEFAULT_ACCESS, linkRole: 'contributor' }, expectRev: 1 });
  const declared: Deps = { ...deps, verifiesVisitors: true };
  assert.equal((await getAccessSettings(declared, meta.id, 'owner')).canIdentifyVisitors, true);
  await setAccessSettings(declared, { id: meta.id, owner: 'owner', settings: { ...DEFAULT_ACCESS, linkRole: 'editor' }, expectRev: 2 });
});

test('getAccessSettings shows a role it does not know as viewer', async () => {
  const adapter = createMemoryAdapter();
  const deps: Deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, access: adapter.access, runtime: runtime() };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'owner' });
  await adapter.access.put(meta.id, { ...DEFAULT_ACCESS, linkRole: 'superuser' } as unknown as AccessSettings, null);
  assert.equal((await getAccessSettings(deps, meta.id, 'owner')).settings.linkRole, 'viewer');
});

test('GrantStore over access settings: a read model of the link and emails; writes for them are refused; people pass through', async () => {
  const adapter = createMemoryAdapter();
  const grants = grantStoreOverAccess(adapter.access, adapter.grants);
  const deps: Deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, access: adapter.access, runtime: runtime(), verifiesVisitors: true };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'owner' });

  assert.deepEqual(await grants.list(meta.id), [], 'no settings, no grants');
  await setAccessSettings(deps, { id: meta.id, owner: 'owner', settings: { ...DEFAULT_ACCESS, linkRole: 'commenter', grants: [{ email: 'a@example.com', role: 'contributor' }, { email: 'b@example.com', role: 'editor' }] }, expectRev: null });
  const projected = await grants.list(meta.id);
  assert.deepEqual(projected.map((g) => [g.subject.kind === 'email' ? g.subject.email : g.subject.kind, g.level]), [['link', 'view'], ['a@example.com', 'interact'], ['b@example.com', 'admin']]);

  // One source of truth: a settings change shows up at once; there is nothing to sync.
  await setAccessSettings(deps, { id: meta.id, owner: 'owner', settings: { ...DEFAULT_ACCESS, linkRole: null, grants: [] }, expectRev: 1 });
  assert.deepEqual(await grants.list(meta.id), []);

  const link = { artifactId: meta.id, subject: { kind: 'link' as const }, level: 'view' as const, createdAt: 't', createdBy: 'owner' };
  await assert.rejects(grants.put(link), (error: { code?: string; message: string }) => error.code === 'unsupported' && /setAccessSettings/.test(error.message));
  await assert.rejects(grants.remove(meta.id, { kind: 'email', email: 'a@example.com' }), /setAccessSettings/);
  await grants.put({ ...link, subject: { kind: 'principal', id: 'u_admin' }, level: 'admin' });
  assert.deepEqual((await grants.list(meta.id)).map((g) => [g.subject.kind, g.level]), [['principal', 'admin']]);
  assert.equal(await grants.remove(meta.id, { kind: 'principal', id: 'u_admin' }), true);
  assert.equal(await grants.removeArtifact(meta.id), 0);
  const bare = grantStoreOverAccess(adapter.access);
  await assert.rejects(bare.put({ ...link, subject: { kind: 'principal', id: 'u' } }), /per-person/);
});

/* ── 3. the capability service: role x identity x link validity x capability ─ */

// `sample`, `mcp`, `assets` and `files` are never public: such a page cannot have a share link at all, so the
// interact-level rung is exercised through `db` writes (interact and up) below.
const DECLARED = { user: {}, db: {}, comments: {}, artifact: {} };
/** Independent of the registry: the minimum level each declared capability needs, and whether it needs a signed-in viewer. */
const NEEDS: Record<string, { min: Level; principal: boolean }> = {
  user: { min: 'view', principal: false },
  db: { min: 'view', principal: true },
  comments: { min: 'view', principal: false },
  artifact: { min: 'admin', principal: true },
  permissions: { min: 'view', principal: false },
};
const RANK: Record<Level, number> = { view: 0, interact: 1, admin: 2, owner: 3 };
const ROLE_LEVEL: Record<AccessRole, Level> = { viewer: 'view', commenter: 'view', contributor: 'interact', editor: 'admin' };
const ROLE_RANK: Record<AccessRole, number> = { viewer: 1, commenter: 2, contributor: 3, editor: 4 };

const VISITORS: readonly { name: string; principal: Principal | null }[] = [
  { name: 'anonymous', principal: null },
  { name: 'signed-in, email not verified', principal: { id: 'u_unverified', guest: false } },
  { name: 'verified, no grant', principal: { id: 'u_verified', guest: false, email: 'verified@example.com' } },
  { name: 'verified grantee', principal: { id: 'u_grantee', guest: false, email: 'Grantee@Example.com' } },
  { name: 'owner', principal: { id: 'u_owner', guest: false, email: 'owner@example.com' } },
];

/** The expected level and comment permission, derived from the ADR's tables rather than from the code. */
function expected(visitor: Principal | null, validLink: boolean, linkRole: AccessRole | null, grant: AccessRole | undefined, verifiedEmailComments: boolean): { level: Level; comment: boolean } | null {
  if (visitor?.id === 'u_owner') return { level: 'owner', comment: true };
  if (!validLink) return null;
  const verified = visitor?.email !== undefined;
  const grantRole = verified && visitor?.email?.toLowerCase() === 'grantee@example.com' ? grant : undefined;
  const rank = Math.max(linkRole ? ROLE_RANK[linkRole] : 0, grantRole ? ROLE_RANK[grantRole] : 0);
  if (rank === 0) return null;
  if (!verified) return { level: 'view', comment: false };
  const role = (['viewer', 'commenter', 'contributor', 'editor'] as const)[rank - 1] as AccessRole;
  return { level: ROLE_LEVEL[role], comment: rank >= 2 || verifiedEmailComments };
}

async function world() {
  const adapter = createMemoryAdapter();
  const deps: Deps = {
    store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, state: adapter.state, access: adapter.access,
    caps: { grants: adapter.grants, docs: adapter.docs, directory: createMemoryDirectory({ people: [] }) },
    runtime: runtime(),
  };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'u_owner', capabilities: DECLARED });
  const { token } = await shareArtifact(deps, { id: meta.id, by: 'u_owner' });
  return { adapter, deps, id: meta.id, token, service: createCapabilityService(deps) };
}

test('service matrix: every role x identity x link validity x capability, against the ADR tables', async () => {
  const { adapter, id, service } = await world();
  let rows = 0;
  let rev: number | null = null;
  for (const linkRole of [null, ...ACCESS_ROLES] as const) for (const grant of [undefined, ...ACCESS_ROLES] as const) for (const verifiedEmailComments of bools) {
    const settings: AccessSettings = { ...DEFAULT_ACCESS, linkRole, verifiedEmailComments, grants: grant ? [{ email: 'grantee@example.com', role: grant }] : [] };
    assert.equal(await adapter.access.put(id, settings, rev), true);
    rev = (rev ?? 0) + 1;
    for (const validLink of bools) for (const visitor of VISITORS) {
      const want = expected(visitor.principal, validLink, linkRole, grant, verifiedEmailComments);
      const label = `${visitor.name} link=${validLink} linkRole=${linkRole} grant=${grant} vec=${verifiedEmailComments}`;
      if (want === null) {
        await assert.rejects(service.context({ artifactId: id, principal: visitor.principal, viaLink: validLink }), /do not have access/, label);
        rows++;
        continue;
      }
      const ctx = await service.context({ artifactId: id, principal: visitor.principal, viaLink: validLink });
      assert.equal(ctx.level, want.level, label);
      assert.equal(ctx.comment, want.comment, label);
      const names = new Set(service.manifest(ctx).map((m) => m.name));
      for (const [name, need] of Object.entries(NEEDS)) {
        const shouldServe: boolean = RANK[want.level] >= RANK[need.min] && (!need.principal || visitor.principal !== null);
        assert.equal(names.has(name), shouldServe, `${name}: ${label}`);
      }
      // can('comment') mirrors the permission, and is null for no viewer (the contract's "platform said nothing").
      assert.equal(await service.call(ctx, 'user', 'can', { name: 'comment' }), visitor.principal === null ? null : want.comment, label);
      // The interact rung: shared `db` documents are writable from interact up by default, and only then.
      assert.equal(await service.call(ctx, 'user', 'can', { name: 'data.write' }), visitor.principal === null ? null : RANK[want.level] >= RANK.interact, label);
      assert.equal(await service.call(ctx, 'user', 'canEdit'), visitor.principal !== null && RANK[want.level] >= RANK.admin, label);
      rows++;
    }
  }
  assert.equal(rows, 500, "5 link settings x 5 grants x 2 flags x 2 link states x 5 visitors");
});

test('comments need the comment permission: view alone may read the conversation, not add to it', async () => {
  const { adapter, id, service } = await world();
  const verified: Principal = { id: 'u_verified', guest: false, email: 'verified@example.com' };
  const open = async (settings: Partial<AccessSettings>, expectRev: number | null) => {
    assert.equal(await adapter.access.put(id, { ...DEFAULT_ACCESS, ...settings }, expectRev), true);
    return service.context({ artifactId: id, principal: verified, viaLink: true });
  };

  const viewer = await open({ linkRole: 'viewer' }, null);
  assert.deepEqual((await service.call(viewer, 'comments', 'list') as { threads: unknown[] }).threads, []);
  await assert.rejects(service.call(viewer, 'comments', 'create', { text: 'hi', anchor: { path: 'p' } }), (e: { code?: string }) => e.code === 'forbidden');

  const commenter = await open({ linkRole: 'commenter' }, 1);
  assert.equal(commenter.level, 'view');
  const created = await service.call(commenter, 'comments', 'create', { text: 'hi', anchor: { path: 'p' } }) as { threadId: string };
  assert.ok(created.threadId);
  await service.call(commenter, 'comments', 'reply', { threadId: created.threadId, text: 'again' });
  await service.call(commenter, 'comments', 'resolve', { threadId: created.threadId });

  const optedIn = await open({ linkRole: 'viewer', verifiedEmailComments: true }, 2);
  assert.equal(optedIn.comment, true);
  await service.call(optedIn, 'comments', 'create', { text: 'from a viewer', anchor: { path: 'q' } });

  // composer_only is unchanged: it still refuses writes first, even for a commenter.
  const publishedComposerOnly = { ...optedIn, config: { composer_only: true } };
  await assert.rejects(service.call({ ...publishedComposerOnly, declared: { ...optedIn.declared, comments: { composer_only: true } } }, 'comments', 'create', { text: 'x' }), (e: { code?: string }) => e.code === 'invalid');
});

test('a contributor writes where db rules allow but cannot republish; an editor can; the owner always can', async () => {
  const { adapter, id, service } = await world();
  const verified: Principal = { id: 'u_verified', guest: false, email: 'verified@example.com' };
  let rev: number | null = null;
  const as = async (linkRole: AccessRole) => {
    assert.equal(await adapter.access.put(id, { ...DEFAULT_ACCESS, linkRole }, rev), true);
    rev = (rev ?? 0) + 1;
    return service.context({ artifactId: id, principal: verified, viaLink: true });
  };
  const contributor = await as('contributor');
  assert.equal(await service.call(contributor, 'user', 'can', { name: 'data.write' }), true, 'interact writes shared documents by default');
  assert.equal(await service.call(contributor, 'user', 'canEdit'), false);
  await service.call(contributor, 'db', 'set', { path: 'roles/r1', data: { applied: true } });
  await assert.rejects(service.call(contributor, 'artifact', 'update', { html: PAGE }), (e: { code?: string }) => e.code === 'forbidden', 'the page itself is for admin and above');

  const commenter = await as('commenter');
  assert.equal(await service.call(commenter, 'user', 'can', { name: 'data.write' }), false, 'a commenter never writes page data');
  const editor = await as('editor');
  assert.equal(editor.level, 'admin');
  assert.equal(await service.call(editor, 'user', 'canEdit'), true);
});

test('as_level narrows level and comment, and never raises either', async () => {
  const { adapter, id, service } = await world();
  assert.equal(await adapter.access.put(id, { ...DEFAULT_ACCESS, linkRole: 'editor' }, null), true);
  const verified: Principal = { id: 'u_verified', guest: false, email: 'verified@example.com' };
  const full = await service.context({ artifactId: id, principal: verified, viaLink: true });
  assert.deepEqual([full.level, full.comment], ['admin', true]);
  const asInteract = await service.context({ artifactId: id, principal: verified, viaLink: true, asLevel: 'interact' });
  assert.deepEqual([asInteract.level, asInteract.comment], ['interact', true]);
  const asView = await service.context({ artifactId: id, principal: verified, viaLink: true, asLevel: 'view' });
  assert.deepEqual([asView.level, asView.comment], ['view', false]);
  const raised = await service.context({ artifactId: id, principal: { id: 'u_unverified', guest: false }, viaLink: true, asLevel: 'owner' });
  assert.deepEqual([raised.level, raised.comment], ['view', false]);
});

test('without access settings the runtime keeps its ADR 0007 behaviour: grants and owner only, signed-in viewers may comment', async () => {
  const { adapter, id, service } = await world();
  const owner = await service.context({ artifactId: id, principal: { id: 'u_owner', guest: false }, viaLink: false });
  assert.deepEqual([owner.level, owner.comment], ['owner', true]);
  await assert.rejects(service.context({ artifactId: id, principal: { id: 'stranger', guest: false }, viaLink: false }), /do not have access/);
  const link = await service.context({ artifactId: id, principal: null, viaLink: true });
  assert.deepEqual([link.level, link.comment], ['view', false]);
  await adapter.grants.put({ artifactId: id, subject: { kind: 'principal', id: 'u_admin' }, level: 'admin', createdAt: 't', createdBy: 'u_owner' });
  const admin = await service.context({ artifactId: id, principal: { id: 'u_admin', guest: false }, viaLink: false });
  assert.deepEqual([admin.level, admin.comment], ['admin', true]);
});

test('with access settings, a per-person grant still counts (settings cannot express it) and stale email/link rows are ignored', async () => {
  const { adapter, id, service } = await world();
  await adapter.grants.put({ artifactId: id, subject: { kind: 'principal', id: 'u_admin' }, level: 'admin', createdAt: 't', createdBy: 'u_owner' });
  // A legacy native row that the settings do not have: the settings are the truth for link and emails.
  await adapter.grants.put({ artifactId: id, subject: { kind: 'email', email: 'ghost@example.com' }, level: 'admin', createdAt: 't', createdBy: 'u_owner' });
  await adapter.grants.put({ artifactId: id, subject: { kind: 'link' }, level: 'admin', createdAt: 't', createdBy: 'u_owner' });
  assert.equal(await adapter.access.put(id, { ...DEFAULT_ACCESS, linkRole: null }, null), true);

  const admin = await service.context({ artifactId: id, principal: { id: 'u_admin', guest: false }, viaLink: false });
  assert.deepEqual([admin.level, admin.comment], ['admin', true]);
  await assert.rejects(service.context({ artifactId: id, principal: { id: 'ghost', guest: false, email: 'ghost@example.com' }, viaLink: true }), /do not have access/);
  await assert.rejects(service.context({ artifactId: id, principal: null, viaLink: true }), /do not have access/, 'a link settings turned off stays off, whatever an old row says');
});

test('HTTP: the manifest reports level and comment, and as_level narrows both the same way the service does', async () => {
  const env = runtimeDeps();
  const deps: Deps = { ...env.deps, access: env.adapter.access };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { user: {}, comments: {} } });
  const { token } = await shareArtifact(deps, { id: meta.id, by: 'u_sean' });
  assert.equal(await env.adapter.access.put(meta.id, { ...DEFAULT_ACCESS, linkRole: 'contributor' }, null), true);
  const api = createApiHandler({ deps, auth: anonymousAuth('u_sean'), baseUrl: 'https://kit.test' });
  const get = async (who: string, query = '', share: string | null = token) => {
    const response = await api(new Request(`https://kit.test/api/artifacts/${meta.id}/cap${query}`, { headers: { authorization: `Bearer ${who}`, ...(share ? { 'x-artifactkit-share': share } : {}) } }));
    return { status: response.status, body: await response.json() as { level?: string; comment?: boolean; manifest?: { name: string }[] } };
  };
  const plain = await get('tok_view');
  assert.deepEqual([plain.status, plain.body.level, plain.body.comment], [200, 'interact', true], 'vic has a verified email, so the contributor link holds in full');
  assert.deepEqual((await get('tok_view', '?as_level=view')).body.comment, false);
  assert.equal((await get('tok_view', '?as_level=owner')).body.level, 'interact', 'as_level never raises');
  assert.equal((await get('tok_guest')).body.level, 'view', 'a signed-in visitor with no verified email is capped at view');
  assert.equal((await get('tok_guest')).body.comment, false);
  assert.equal((await get('tok_view', '', null)).status, 403, 'settings need the live share link');
  assert.equal((await get('tok_sean', '', null)).body.level, 'owner');
});
