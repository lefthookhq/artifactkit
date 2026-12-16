/**
 * ADR 0011, PR 6: the artifact policy (who beyond the owner may read and comment), `visibility`, the
 * `artifact_visibility` tool, `listVisible`, the `mine` filter, share-link redaction and `visibilityPolicy`.
 * Everything is default-off, so the first block proves a mount with no policy, and a mount with the explicit
 * owner-only policy, answer every tool exactly as before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createArtifactTools, TOOL_GROUPS, type ToolOptions, type ToolResult } from '../src/mcp/tools.ts';
import { delegatedAuth } from '../src/mcp/auth.ts';
import { ownerOnlyPolicy, visibilityPolicy, type ArtifactPolicy } from '../src/application/policy.ts';
import { getArtifact, setArtifactVisibility, publishArtifact, listVisibleArtifacts, type Deps } from '../src/application/artifacts.ts';
import { createEventService } from '../src/application/events.ts';
import { redeemUpload } from '../src/application/upload.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { createKvAdapter } from '../src/adapters/cloudflare/kv.ts';
import { createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { nodeRuntime, collectingEvents } from '../src/adapters/runtime/node.ts';
import { kindOf as webhookEventKind, EVENT_KINDS } from '../src/domain/webhook.ts';
import { isVisibleTo, selectVisible } from '../src/domain/visibility.ts';
import type { ArtifactMeta } from '../src/domain/artifact/artifact.ts';
import type { ArtifactStore, StoreMetadataOptions } from '../src/ports/index.ts';
import { fakeKv, freshPglite, freshSupabaseDb, PAGE } from './helpers.ts';

const body = (result: ToolResult) => JSON.parse(result.content[0]!.text);
const BASE = 'https://kit.example';

const HTML = `<!doctype html><html><body>
<h1 data-artifact-key="title">Q3 plan</h1>
<section data-artifact-key="pricing"><p>Pricing is simple.</p></section>
</body></html>`;

/** Principals: Alex owns; Bea and Cy are teammates in acme; Dee is in another organisation; Eve is a stranger. */
const alex = { principal: { id: 'alex', label: 'Alex', org: 'acme' } };
const bea = { principal: { id: 'bea', label: 'Bea', org: 'acme' } };
const cy = { principal: { id: 'cy', org: 'acme' } };
const dee = { principal: { id: 'dee', label: 'Dee', org: 'globex' } };
const eve = { principal: { id: 'eve', label: 'Eve' } };
const TEAM = new Set(['alex', 'bea', 'cy', 'dee']);
const policy = (): ArtifactPolicy => visibilityPolicy({ isTeamMember: (principal) => TEAM.has(principal.id) });

interface Mount {
  deps: Deps;
  store: ArtifactStore;
  events: ReturnType<typeof collectingEvents>;
}

async function mountDeps(options: StoreMetadataOptions = {}, extra: Partial<Deps> = {}): Promise<Mount> {
  const adapter = createMemoryAdapter(options);
  const events = collectingEvents();
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    state: adapter.state,
    caps: { grants: adapter.grants, docs: adapter.docs, tickets: adapter.tickets },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events }),
    ...extra,
  };
  return { deps, store: adapter.store, events };
}

const ALL_TOOLS: Partial<ToolOptions> = { restore: true, resolveComments: true, agentComments: true };
const tools = (deps: Deps, options: Partial<ToolOptions> = {}) =>
  createArtifactTools(deps, { auth: delegatedAuth(), baseUrl: BASE, ...ALL_TOOLS, ...options });

/** Publish as Alex and return the id; `team` shares it with the team. */
async function publish(deps: Deps, visibility?: 'team', html = HTML) {
  const owner = createArtifactTools(deps, { auth: delegatedAuth(), baseUrl: BASE, only: ['artifact_publish', 'artifact_visibility'] });
  const { id } = body(await owner.call('artifact_publish', { title: 'Q3', html }, alex));
  if (visibility) await owner.call('artifact_visibility', { id, visibility }, alex);
  return id as string;
}
const withVisibility = { keepsVisibility: true, keepsOwnerOrg: true };

/* ── default-off: byte for byte ────────────────────────────────────────── */

const argsFor = (id: string): Record<string, Record<string, unknown>> => ({
  artifact_restore: { id, version: 1, expectedVersion: 2 },
  artifact_comment_resolve: { id, threadId: 'thr_aaaaaaaaaaaaaaaa', status: 'resolved' },
  artifact_comment_add: { id, body: 'hello', quote: 'Pricing' },
  artifact_update: { id, expectedVersion: 1, html: PAGE },
  artifact_upload_url: { operation: 'update', id, expectedVersion: 1 },
  artifact_get: { id },
  artifact_list: {},
  artifact_search: { query: 'Pricing' },
  artifact_review: { id },
  artifact_comments: { id },
  artifact_comment_reply: { id, threadId: 'thr_aaaaaaaaaaaaaaaa', body: 'hello' },
  artifact_events: { id },
  artifact_share: { id },
  artifact_unshare: { id },
  artifact_state_get: { id, key: 'k' },
  artifact_state_set: { id, key: 'k', value: 'v' },
  artifact_state_list: { id },
  artifact_data: { id, action: 'list', collection: 'c' },
  artifact_delete: { id },
});

test('every tool answers a stranger exactly as before when the policy is absent, owner-only, or the artifact is private', async () => {
  const run = async (configure: (deps: Deps) => Deps, mountOptions: StoreMetadataOptions = {}, listsTotal = false) => {
    const { deps } = await mountDeps(mountOptions);
    const configured = configure(deps);
    const t = tools(configured);
    const id = await publish(deps);
    const out: unknown[] = [];
    for (const [name, args] of Object.entries(argsFor(id))) {
      let stripped = JSON.stringify(await t.call(name, args, eve)).replaceAll(id, '<id>');
      // A visible scope is the one deliberate difference: its list also says how many matched.
      if (listsTotal && name === 'artifact_list') stripped = stripped.replace(',\\n  \\"total\\": 0', '');
      out.push({ name, stripped });
    }
    return out;
  };
  const none = await run((deps) => deps);
  assert.ok(none.length >= 15);
  assert.deepEqual(await run((deps) => ({ ...deps, policy: ownerOnlyPolicy })), none);
  // A visibility policy over a PRIVATE artifact is the owner rule too, and says nothing new to a stranger.
  assert.deepEqual(await run((deps) => ({ ...deps, policy: policy() }), withVisibility, true), none);
});

test('the policy never changes what the owner sees, except the new keys a configured mount can have', async () => {
  const plain = await mountDeps();
  const configured = await mountDeps({}, { policy: ownerOnlyPolicy });
  const a = tools(plain.deps);
  const b = tools(configured.deps);
  const idA = await publish(plain.deps);
  const idB = await publish(configured.deps);
  const left = body(await a.call('artifact_get', { id: idA }, alex));
  const right = body(await b.call('artifact_get', { id: idB }, alex));
  const { mine, ...rest } = right;
  assert.equal(mine, true);
  // Two mounts, two clocks: the version timestamps are the only thing that may differ.
  const sameTime = (v: { versions: { createdAt: string }[] }) => ({ ...v, versions: v.versions.map((entry) => ({ ...entry, createdAt: '' })) });
  assert.deepEqual(sameTime({ ...rest, id: left.id, url: left.url }), sameTime(left));
});

test('a mount with no policy and no visibility store lists the same tools as before, and artifact_visibility is not one of them', async () => {
  const { deps } = await mountDeps();
  const names = tools(deps).specs.map((s) => s.name);
  assert.equal(names.includes('artifact_visibility'), false);
  const list = tools(deps).specs.find((s) => s.name === 'artifact_list')!;
  assert.deepEqual(Object.keys((list.inputSchema as { properties: object }).properties), ['limit']);
  assert.equal(list.description, 'List the artifacts you own, newest first.');
});

/* ── reads and comments under visibilityPolicy ─────────────────────────── */

test('a teammate reads a team artifact: get, comments, events, review, state, single-artifact search', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps);
  const id = await publish(deps, 'team');
  const got = body(await t.call('artifact_get', { id }, bea));
  assert.equal(got.id, id);
  assert.match(got.html, /Pricing is simple/);
  assert.equal(got.mine, false);
  assert.equal(got.visibility, 'team');
  assert.equal(body(await t.call('artifact_comments', { id }, bea)).id, id);
  assert.equal(body(await t.call('artifact_review', { id }, bea)).id, id);
  assert.deepEqual(body(await t.call('artifact_state_list', { id }, bea)).keys, []);
  assert.equal(body(await t.call('artifact_state_get', { id, key: 'k' }, bea)).value, null);
  const found = body(await t.call('artifact_search', { query: 'pricing', artifactId: id }, bea));
  assert.equal(found.matches.length, 1);
});

test('events are readable by a teammate when the mount has an event log', async () => {
  const adapter = createMemoryAdapter(withVisibility);
  const log = createEventService({ log: adapter.events, clock: { now: () => new Date() }, downstream: collectingEvents() });
  const deps: Deps = {
    store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, events: log, policy: policy(),
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events: log }),
  };
  const t = tools(deps);
  const id = await publish(deps, 'team');
  assert.equal(body(await t.call('artifact_events', { id }, bea)).id, id);
  assert.equal(body(await t.call('artifact_events', { id }, eve)).error, 'not_found');
});

test('a private artifact is not readable by a teammate, with the same codes a stranger always got', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps);
  const id = await publish(deps);
  assert.equal(body(await t.call('artifact_get', { id }, bea)).error, 'forbidden');
  assert.equal(body(await t.call('artifact_comments', { id }, bea)).error, 'not_found');
  assert.equal(body(await t.call('artifact_review', { id }, bea)).error, 'not_found');
  assert.equal(body(await t.call('artifact_state_list', { id }, bea)).error, 'forbidden');
  assert.equal(body(await t.call('artifact_search', { query: 'x', artifactId: id }, bea)).error, 'forbidden');
});

test('a teammate comments under their own identity; the owner’s name never appears on it', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps);
  const id = await publish(deps, 'team');
  const opened = body(await t.call('artifact_comment_add', { id, body: 'Is this right?', quote: 'Pricing' }, bea));
  assert.equal(opened.comment.authorName, 'Bea');
  const threads = await deps.comments.listThreads(id);
  assert.equal(threads[0]!.comments[0]!.authorId, 'bea');
  // No label: a teammate is "Team member", never "Artifact owner".
  const reply = body(await t.call('artifact_comment_reply', { id, threadId: opened.threadId, body: 'ok' }, cy));
  assert.equal(reply.comment.authorName, 'Team member');
  assert.equal((await deps.comments.listThreads(id))[0]!.comments.at(-1)!.authorId, 'cy');
  // An agent's byline names the teammate it acts for.
  const origin = { kind: 'agent', agent: 'Claude' };
  const agent = body(await t.call('artifact_comment_reply', { id, threadId: opened.threadId, body: 'noted', origin }, bea));
  assert.equal(agent.comment.authorName, 'Claude for Bea');
  const resolved = body(await t.call('artifact_comment_resolve', { id, threadId: opened.threadId, status: 'resolved' }, bea));
  assert.equal(resolved.status, 'resolved');
});

test('read and comment are all a teammate gets: every write and manage tool stays owner-only', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps, { only: [...Object.values(TOOL_GROUPS).flat()] });
  const id = await publish(deps, 'team');
  const refused = async (name: string, args: Record<string, unknown>) => body(await t.call(name, args, bea)).error;
  assert.equal(await refused('artifact_update', { id, expectedVersion: 1, html: PAGE }), 'forbidden');
  assert.equal(await refused('artifact_share', { id }), 'forbidden');
  assert.equal(await refused('artifact_unshare', { id }), 'forbidden');
  assert.equal(await refused('artifact_delete', { id }), 'forbidden');
  assert.equal(await refused('artifact_visibility', { id, visibility: 'private' }), 'forbidden');
  assert.equal(await refused('artifact_restore', { id, version: 1, expectedVersion: 2 }), 'not_found');
  assert.equal(await refused('artifact_state_set', { id, key: 'k', value: 'v' }), 'forbidden');
  assert.equal((await getArtifact(deps, id)).meta.visibility, 'team');
});

test('a teammate cannot learn a share link: shareUrl is redacted for anyone but the owner', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps);
  const id = await publish(deps, 'team');
  const shared = body(await t.call('artifact_share', { id }, alex));
  assert.match(shared.shareUrl, /^https:\/\/kit\.example\/s\//);
  assert.equal(body(await t.call('artifact_get', { id }, alex)).shareUrl, shared.shareUrl);
  const asBea = body(await t.call('artifact_get', { id }, bea));
  assert.equal(asBea.shareUrl, null);
  assert.equal(JSON.stringify(asBea).includes(shared.shareUrl.split('/s/')[1]), false);
  const listed = body(await t.call('artifact_list', {}, bea));
  assert.equal(JSON.stringify(listed).includes(shared.shareUrl.split('/s/')[1]), false);
});

/* ── organisations ─────────────────────────────────────────────────────── */

test('team never crosses organisations: not in get, comments, list, search or the total', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps);
  const id = await publish(deps, 'team');
  assert.equal(body(await t.call('artifact_get', { id }, dee)).error, 'forbidden');
  assert.equal(body(await t.call('artifact_comments', { id }, dee)).error, 'not_found');
  assert.equal(body(await t.call('artifact_comment_add', { id, body: 'hi' }, dee)).error, 'not_found');
  const listed = body(await t.call('artifact_list', {}, dee));
  assert.deepEqual([listed.artifacts.length, listed.total], [0, 0]);
  assert.equal(body(await t.call('artifact_search', { query: 'pricing' }, dee)).matches.length, 0);
  // A principal with no organisation at all is not in acme either.
  assert.equal(body(await t.call('artifact_get', { id }, eve)).error, 'forbidden');
  assert.deepEqual(body(await t.call('artifact_list', {}, bea)).total, 1);
});

test('isTeamMember has the last word, and a policy that throws or answers loosely never opens the door', async () => {
  const picky = visibilityPolicy({ isTeamMember: (principal) => principal.id === 'bea' });
  const { deps } = await mountDeps(withVisibility, { policy: picky });
  const t = tools(deps);
  const id = await publish(deps, 'team');
  assert.equal(body(await t.call('artifact_get', { id }, bea)).id, id);
  assert.equal(body(await t.call('artifact_get', { id }, cy)).error, 'forbidden');
  // The listing is the policy's too: Cy sees none of it, and the total does not leak the count.
  assert.deepEqual(body(await t.call('artifact_list', {}, cy)), { artifacts: [], total: 0 });

  const loose = { authorize: () => 'yes' as unknown as boolean };
  assert.equal(body(await tools({ ...deps, policy: loose }).call('artifact_get', { id }, bea)).error, 'forbidden');
  const throwing = { authorize: () => { throw new Error('directory down'); } };
  assert.equal(body(await tools({ ...deps, policy: throwing }).call('artifact_get', { id }, bea)).error, 'internal');
});

test('the policy decides across every candidate before the page is cut and the total counted', async () => {
  const denied = new Set<string>();
  const filtering = visibilityPolicy({ isTeamMember: (_principal, meta) => !denied.has(meta.id) });
  const { deps } = await mountDeps(withVisibility, { policy: filtering });
  const t = tools(deps);
  const ids: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    ids.push(await publish(deps, 'team'));
  }
  // All three refused: no artifacts, and a total that does not depend on the page size or reveal the count.
  ids.forEach((id) => denied.add(id));
  for (const limit of [1, 2, 3, 100]) {
    assert.deepEqual(body(await t.call('artifact_list', { limit }, bea)), { artifacts: [], total: 0 }, `limit ${limit}`);
  }
  // The two newest refused, the oldest readable: the refusals must not crowd it out of a page of one.
  denied.delete(ids[0]!);
  const page = body(await t.call('artifact_list', { limit: 1 }, bea));
  assert.deepEqual(page.artifacts.map((a: { id: string }) => a.id), [ids[0]]);
  assert.equal(page.total, 1);
  // Search is bounded after the policy has spoken, too.
  assert.deepEqual(body(await t.call('artifact_search', { query: 'pricing' }, bea)).matches.map((m: { artifactId: string }) => m.artifactId), [ids[0]]);
});

test('the owner is never asked: a policy cannot lock an owner out', async () => {
  const asked: string[] = [];
  const { deps } = await mountDeps(withVisibility, { policy: { authorize: (input) => { asked.push(input.principal.id); return false; } } });
  const t = tools(deps);
  const id = await publish(deps);
  assert.equal(body(await t.call('artifact_get', { id }, alex)).id, id);
  assert.equal(body(await t.call('artifact_comments', { id }, alex)).id, id);
  assert.deepEqual(asked, []);
  await t.call('artifact_get', { id }, bea);
  assert.deepEqual(asked, ['bea']);
});

/* ── list, mine, search ────────────────────────────────────────────────── */

test('artifact_list: own and team artifacts, `mine` narrows, `total` counts past the limit', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps);
  const mineId = (await t.call('artifact_publish', { title: 'Bea private', html: HTML }, bea), body(await t.call('artifact_list', {}, bea)).artifacts[0].id) as string;
  await publish(deps, 'team');
  await publish(deps, 'team');
  await publish(deps); // Alex private: invisible to Bea
  const all = body(await t.call('artifact_list', {}, bea));
  assert.equal(all.artifacts.length, 3);
  assert.equal(all.total, 3);
  assert.equal(all.artifacts.filter((a: { mine: boolean }) => a.mine).length, 1);
  assert.ok(all.artifacts.some((a: { id: string }) => a.id === mineId));
  const mine = body(await t.call('artifact_list', { mine: true }, bea));
  assert.deepEqual(mine.artifacts.map((a: { id: string }) => a.id), [mineId]);
  assert.equal(mine.total, undefined);
  const page = body(await t.call('artifact_list', { limit: 1 }, bea));
  assert.deepEqual([page.artifacts.length, page.total], [1, 3]);
  // Alex sees all four of his plus nothing of Bea's private one.
  assert.equal(body(await t.call('artifact_list', {}, alex)).total, 3);
});

test('a policy with a scope advertises `mine`; one without does not change the list tool', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const spec = tools(deps).specs.find((s) => s.name === 'artifact_list')!;
  assert.ok('mine' in (spec.inputSchema as { properties: object }).properties);
  const bare = tools({ ...deps, policy: { authorize: () => false } }).specs.find((s) => s.name === 'artifact_list')!;
  assert.deepEqual(Object.keys((bare.inputSchema as { properties: object }).properties), ['limit']);
});

test('a visible scope on a store that cannot list it is `unsupported`, not a quiet fall back to the owner’s list', async () => {
  const { deps } = await mountDeps({}, { policy: policy() }); // no keepsVisibility
  const t = tools(deps);
  const answer = body(await t.call('artifact_list', {}, bea));
  assert.equal(answer.error, 'unsupported');
  assert.equal(body(await t.call('artifact_search', { query: 'x' }, bea)).error, 'unsupported');
  assert.equal(body(await t.call('artifact_list', { mine: true }, bea)).artifacts.length, 0);
  await assert.rejects(listVisibleArtifacts(deps, { owner: 'bea' }), /cannot list artifacts beyond/);
});

test('artifact_search across artifacts covers the teammates’ team artifacts and never their private ones', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps);
  const teamId = await publish(deps, 'team', HTML.replace('Pricing is simple', 'Zebra pricing'));
  await publish(deps, undefined, HTML.replace('Pricing is simple', 'Zebra secret'));
  const found = body(await t.call('artifact_search', { query: 'zebra' }, bea));
  assert.deepEqual(found.matches.map((m: { artifactId: string }) => m.artifactId), [teamId]);
  assert.equal(found.scanned.artifacts, 1);
  assert.equal(body(await t.call('artifact_search', { query: 'zebra' }, alex)).matches.length, 2);
});

test('search ignores a host SearchIndex for a visible scope, because the index is keyed by owner', async () => {
  let asked = 0;
  const { deps } = await mountDeps(withVisibility, { policy: policy(), search: { search: async () => { asked += 1; return []; } } });
  const t = tools(deps);
  await publish(deps, 'team');
  assert.equal(body(await t.call('artifact_search', { query: 'pricing' }, bea)).matches.length, 1);
  assert.equal(asked, 0);
});

/* ── artifact_visibility ───────────────────────────────────────────────── */

test('artifact_visibility is opt-in by selection, hidden where unwired, owner only, idempotent and audited', async () => {
  const { deps, events } = await mountDeps(withVisibility, { policy: policy() });
  assert.equal(tools(deps).specs.some((s) => s.name === 'artifact_visibility'), false);
  assert.equal(tools(deps, { except: [] }).specs.some((s) => s.name === 'artifact_visibility'), false);
  const t = tools(deps, { only: [...TOOL_GROUPS.visibility, 'artifact_publish', 'artifact_get'] });
  assert.deepEqual(t.specs.map((s) => s.name).sort(), ['artifact_get', 'artifact_publish', 'artifact_visibility']);

  const id = body(await t.call('artifact_publish', { title: 'T', html: PAGE }, alex)).id as string;
  const first = body(await t.call('artifact_visibility', { id, visibility: 'team' }, alex));
  assert.deepEqual([first.visibility, first.changed], ['team', true]);
  const again = body(await t.call('artifact_visibility', { id, visibility: 'team' }, alex));
  assert.deepEqual([again.visibility, again.changed], ['team', false]);
  assert.equal(events.seen.filter((e) => e.type === 'artifact.visibility_changed').length, 1);
  assert.deepEqual(events.seen.find((e) => e.type === 'artifact.visibility_changed'), { type: 'artifact.visibility_changed', id, by: 'alex', visibility: 'team' });
  assert.equal(body(await t.call('artifact_visibility', { id, visibility: 'private' }, bea)).error, 'forbidden');
  assert.equal(body(await t.call('artifact_visibility', { id, visibility: 'everyone' }, alex)).error, 'invalid');
  assert.equal(body(await t.call('artifact_visibility', { id }, alex)).error, 'invalid');
  assert.equal(body(await t.call('artifact_visibility', { id: 'art_aaaaaaaaaaaaaaaa', visibility: 'team' }, alex)).error, 'not_found');

  const back = body(await t.call('artifact_visibility', { id, visibility: 'private' }, alex));
  assert.deepEqual([back.visibility, back.changed], ['private', true]);
  // Private is the absence of the field, so private metadata has the shape it always had.
  assert.equal('visibility' in (await getArtifact(deps, id)).meta, false);

  // Not wired: hideUnwired drops it; and the default store refuses team rather than leaving it private.
  const bare = await mountDeps();
  assert.equal(tools(bare.deps, { only: ['artifact_visibility'], hideUnwired: true }).specs.length, 0);
  const unwired = tools(bare.deps, { only: ['artifact_visibility', 'artifact_publish'] });
  const bareId = body(await unwired.call('artifact_publish', { title: 'T', html: PAGE }, alex)).id as string;
  assert.equal(body(await unwired.call('artifact_visibility', { id: bareId, visibility: 'team' }, alex)).error, 'unsupported');
  assert.equal(body(await unwired.call('artifact_visibility', { id: bareId, visibility: 'private' }, alex)).changed, false);
});

test('the write gate covers artifact_visibility, and a visibility change is a metadata-only commit', async () => {
  let open = true;
  const { deps } = await mountDeps(withVisibility, { writeGate: { check: ({ op }) => (open || op !== 'visibility' ? { open: true } : { open: false, message: 'paused' }) } });
  const t = tools(deps, { only: ['artifact_visibility', 'artifact_publish'] });
  const id = body(await t.call('artifact_publish', { title: 'T', html: PAGE }, alex)).id as string;
  open = false;
  assert.equal(body(await t.call('artifact_visibility', { id, visibility: 'team' }, alex)).error, 'unavailable');
  open = true;
  const before = (await getArtifact(deps, id)).meta;
  await setArtifactVisibility(deps, { id, by: 'alex', visibility: 'team' });
  const after = (await getArtifact(deps, id)).meta;
  assert.deepEqual([after.version, after.updatedAt, after.versions], [before.version, before.updatedAt, before.versions]);
});

test('the webhook catalogue names the new event', () => {
  assert.ok(EVENT_KINDS.includes('artifact.visibility_changed'));
  assert.equal(webhookEventKind({ type: 'artifact.visibility_changed', id: 'x' as never, by: 'a', visibility: 'team' }), 'artifact.visibility_changed');
});

/* ── defaultVisibility ─────────────────────────────────────────────────── */

test('defaultVisibility is read once at publish, stamped, and never alters an existing artifact', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  let setting: 'private' | 'team' = 'team';
  const t = tools(deps, { defaultVisibility: () => setting });
  const teamId = body(await t.call('artifact_publish', { title: 'A', html: PAGE }, alex)).id as string;
  setting = 'private';
  const privateId = body(await t.call('artifact_publish', { title: 'B', html: PAGE }, alex)).id as string;
  setting = 'team';
  assert.equal((await getArtifact(deps, teamId)).meta.visibility, 'team');
  assert.equal('visibility' in (await getArtifact(deps, privateId)).meta, false);
  assert.equal(body(await t.call('artifact_get', { id: privateId }, bea)).error, 'forbidden');
  assert.equal(body(await t.call('artifact_get', { id: teamId }, bea)).id, teamId);
  setting = 'private';
  assert.equal(body(await t.call('artifact_get', { id: teamId }, bea)).id, teamId, 'flipping the default leaves a published artifact alone');

  assert.equal((await getArtifact(deps, body(await tools(deps, { defaultVisibility: 'team' }).call('artifact_publish', { title: 'C', html: PAGE }, alex)).id)).meta.visibility, 'team');
  assert.equal('visibility' in (await getArtifact(deps, body(await tools(deps, { defaultVisibility: 'private' }).call('artifact_publish', { title: 'D', html: PAGE }, alex)).id)).meta, false);
  // The function is asked who is publishing.
  const seen: string[] = [];
  await tools(deps, { defaultVisibility: ({ principal }) => (seen.push(principal.id), 'private') }).call('artifact_publish', { title: 'E', html: PAGE }, bea);
  assert.deepEqual(seen, ['bea']);
});

test('a fixed team default on a store that cannot keep visibility fails at construction; a function fails at that publish', async () => {
  const { deps } = await mountDeps();
  assert.throws(() => tools(deps, { defaultVisibility: 'team' }), /does not keep artifact visibility/);
  assert.throws(() => tools(deps, { defaultVisibility: 'everyone' as never }), /defaultVisibility is/);
  assert.doesNotThrow(() => tools(deps, { defaultVisibility: 'private' }));
  const t = tools(deps, { defaultVisibility: () => 'team' });
  const answer = body(await t.call('artifact_publish', { title: 'T', html: PAGE }, alex));
  assert.equal(answer.error, 'unsupported');
  assert.equal((await deps.store.list('alex')).length, 0);
  const wrong = tools(deps, { defaultVisibility: (() => 'maybe') as never });
  assert.equal(body(await wrong.call('artifact_publish', { title: 'T', html: PAGE }, alex)).error, 'internal');
});

test('an upload ticket minted under a team default publishes as team when redeemed', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const t = tools(deps, { defaultVisibility: 'team' });
  const minted = body(await t.call('artifact_upload_url', { operation: 'publish', title: 'Big' }, alex));
  const ticket = (minted.url as string).split('/').pop() as string;
  const redeemed = await redeemUpload(deps, { ticket, scope: 'new', read: async () => PAGE });
  assert.equal(redeemed.meta.visibility, 'team');
  const update = body(await t.call('artifact_upload_url', { operation: 'update', id: redeemed.meta.id, expectedVersion: 1 }, alex));
  const back = await redeemUpload(deps, { ticket: (update.url as string).split('/').pop() as string, scope: redeemed.meta.id, read: async () => `${PAGE}<!-- v2 -->` });
  assert.equal(back.meta.visibility, 'team', 'an update leaves visibility alone');
});

test('publishArtifact refuses team on a store that cannot keep it and stores nothing for private', async () => {
  const { deps } = await mountDeps();
  await assert.rejects(publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', visibility: 'team' }), /does not keep artifact visibility/);
  const ok = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', visibility: 'private' });
  assert.equal('visibility' in ok.meta, false);
  await assert.rejects(publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', visibility: 'all' as never }), /visibility is/);
});

/* ── hooks ─────────────────────────────────────────────────────────────── */

test('responses.success is told what the caller may do', async () => {
  const { deps } = await mountDeps(withVisibility, { policy: policy() });
  const allowed: { tool: string; who: string; actions: string[] | undefined }[] = [];
  const t = tools(deps, {
    responses: { success: ({ tool, principal, allowed: set, payload }) => { allowed.push({ tool, who: principal.id, actions: set && [...set].sort() }); return payload; } },
  });
  const id = await publish(deps, 'team');
  await t.call('artifact_get', { id }, alex);
  await t.call('artifact_get', { id }, bea);
  await t.call('artifact_list', {}, bea);
  const gets = allowed.filter((entry) => entry.tool === 'artifact_get');
  assert.deepEqual(gets.map((g) => g.actions), [['comment', 'manage', 'read', 'write'], ['comment', 'read']]);
  assert.equal(allowed.find((entry) => entry.tool === 'artifact_list')!.actions, undefined);
});

/* ── the helpers ───────────────────────────────────────────────────────── */

test('visibilityPolicy and ownerOnlyPolicy answer as documented', async () => {
  const meta = (extra: Partial<ArtifactMeta>): ArtifactMeta => ({ id: 'art_aaaaaaaaaaaaaaaa', owner: 'alex', ...extra }) as ArtifactMeta;
  const p = policy();
  const ask = (principal: { id: string; org?: string }, action: 'read' | 'comment' | 'write' | 'manage', m: ArtifactMeta) =>
    p.authorize({ principal, action, meta: m, tool: 't' });
  assert.equal(await ask({ id: 'bea', org: 'acme' }, 'read', meta({ visibility: 'team' })), true);
  assert.equal(await ask({ id: 'bea', org: 'acme' }, 'comment', meta({ visibility: 'team', ownerOrg: 'acme' })), true);
  assert.equal(await ask({ id: 'bea', org: 'acme' }, 'write', meta({ visibility: 'team' })), false);
  assert.equal(await ask({ id: 'bea', org: 'acme' }, 'manage', meta({ visibility: 'team' })), false);
  assert.equal(await ask({ id: 'bea', org: 'acme' }, 'read', meta({})), false);
  assert.equal(await ask({ id: 'bea', org: 'acme' }, 'read', meta({ visibility: 'team', ownerOrg: 'globex' })), false);
  assert.equal(await ask({ id: 'bea' }, 'read', meta({ visibility: 'team', ownerOrg: 'acme' })), false);
  assert.equal(await ask({ id: 'bea' }, 'read', meta({ visibility: 'team' })), true, 'an artifact with no recorded organisation admits any');
  assert.equal(await ask({ id: 'alex' }, 'manage', meta({})), true);
  assert.deepEqual(await p.scope!({ principal: { id: 'bea', org: 'acme' } }), { kind: 'visible', owner: 'bea', org: 'acme' });
  assert.deepEqual(await p.scope!({ principal: { id: 'bea' } }), { kind: 'visible', owner: 'bea' });
  assert.deepEqual(await p.scope!({ principal: { id: 'bea', org: 'acme' }, mine: true }), { kind: 'owner', owner: 'bea' });
  assert.equal(await ownerOnlyPolicy.authorize({ principal: { id: 'bea' }, action: 'read', meta: meta({ visibility: 'team' }), tool: 't' }), false);
  assert.deepEqual(await ownerOnlyPolicy.scope!({ principal: { id: 'bea', org: 'x' } }), { kind: 'owner', owner: 'bea' });
  assert.throws(() => visibilityPolicy({} as never), /isTeamMember/);
});

test('isVisibleTo and selectVisible are the one definition of the team list', () => {
  const at = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
  const m = (id: string, owner: string, extra: Partial<ArtifactMeta>, n: number) => ({ id, owner, updatedAt: at(n), ...extra }) as ArtifactMeta;
  const metas = [
    m('a', 'bea', {}, 1), m('b', 'alex', { visibility: 'team', ownerOrg: 'acme' }, 2), m('c', 'alex', {}, 3),
    m('d', 'dee', { visibility: 'team', ownerOrg: 'globex' }, 4), m('e', 'fay', { visibility: 'team' }, 5),
  ];
  assert.deepEqual(metas.map((x) => isVisibleTo(x, 'bea', 'acme')), [true, true, false, false, true]);
  const { items, total } = selectVisible(metas, { owner: 'bea', org: 'acme', limit: 2 });
  assert.deepEqual(items.map((x) => x.id), ['e', 'b']);
  assert.equal(total, 3);
  assert.deepEqual(selectVisible(metas, { owner: 'bea', limit: 10 }).items.map((x) => x.id), ['e', 'a']);
});

/* ── stores ────────────────────────────────────────────────────────────── */

type StoreCase = { name: string; make: (options: StoreMetadataOptions) => Promise<Mount> };

const runtime = () => nodeRuntime({ secret: 'test-secret-value-0123456789' });
const storeCases: StoreCase[] = [
  { name: 'memory', make: (options) => mountDeps(options) },
  {
    name: 'fs',
    make: async (options) => {
      const a = createFsAdapter(await mkdtemp(join(tmpdir(), 'artifactkit-vis-')), options);
      return { store: a.store, events: collectingEvents(), deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'cloudflare-kv',
    make: async (options) => {
      const a = createKvAdapter(fakeKv(), options);
      return { store: a.store, events: collectingEvents(), deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'postgres (pglite)',
    make: async (options) => {
      const { pool } = await freshPglite();
      const a = createPostgresAdapter(pool, options);
      return { store: a.store, events: collectingEvents(), deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'postgres (pglite, own schema)',
    make: async (options) => {
      const { pool } = await freshPglite('artifactkit');
      const a = createPostgresAdapter(pool, { schema: 'artifactkit', ...options });
      return { store: a.store, events: collectingEvents(), deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'supabase',
    make: async (options) => {
      const { client } = await freshSupabaseDb();
      const a = createSupabaseAdapter(client, options);
      return { store: a.store, events: collectingEvents(), deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
];

for (const { name, make } of storeCases) {
  test(`[${name}] visibility round-trips through publish, update, share and back to private`, async () => {
    const { deps, store } = await make(withVisibility);
    assert.equal(store.capabilities.keepsVisibility, true);
    const pub = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', ownerOrg: 'acme', visibility: 'team' });
    const id = pub.meta.id;
    assert.equal((await store.get(id))?.visibility, 'team');
    // A content update, a rename and a share all rewrite the row: none may lose it.
    const { updateArtifact, shareArtifact, unshareArtifact } = await import('../src/application/artifacts.ts');
    await updateArtifact(deps, { id, by: 'alex', expectedVersion: 1, title: 'T2' });
    await shareArtifact(deps, { id, by: 'alex' });
    assert.equal((await store.get(id))?.visibility, 'team');
    await unshareArtifact(deps, { id, by: 'alex' });
    assert.equal((await store.get(id))?.visibility, 'team');
    assert.equal((await store.get(id))?.ownerOrg, 'acme');

    const priv = await setArtifactVisibility(deps, { id, by: 'alex', visibility: 'private' });
    assert.equal('visibility' in priv.meta, false);
    assert.equal('visibility' in ((await store.get(id)) ?? {}), false);
    assert.equal((await setArtifactVisibility(deps, { id, by: 'alex', visibility: 'team' })).meta.visibility, 'team');
    assert.equal((await store.get(id))?.visibility, 'team');
    assert.equal((await store.get(id))?.version, 1, 'neither a visibility change nor a rename moves the version');
    await assert.rejects(setArtifactVisibility(deps, { id, by: 'bea', visibility: 'private' }), /Only the owner/);
  });

  test(`[${name}] listVisible: own plus team of the caller's organisation, newest change first, bounded, with a total`, async () => {
    const { deps, store } = await make(withVisibility);
    assert.equal(typeof store.listVisible, 'function');
    const mk = async (owner: string, ownerOrg: string | undefined, visibility?: 'team') => {
      await new Promise((resolve) => setTimeout(resolve, 5)); // distinct updatedAt, so the order is the publish order
      return (await publishArtifact(deps, { title: `${owner}-${ownerOrg ?? 'none'}-${visibility ?? 'private'}`, html: PAGE, owner, ...(ownerOrg ? { ownerOrg } : {}), ...(visibility ? { visibility } : {}) })).meta;
    };
    const mine = await mk('bea', 'acme');
    await mk('alex', 'acme');                        // private, another owner
    const teamAcme = await mk('alex', 'acme', 'team');
    await mk('dee', 'globex', 'team');               // another organisation
    const teamNoOrg = await mk('fay', undefined, 'team');
    const listed = await store.listVisible!({ owner: 'bea', org: 'acme', limit: 50 });
    assert.deepEqual(listed.items.map((m) => m.id), [teamNoOrg.id, teamAcme.id, mine.id]);
    assert.equal(listed.total, 3);
    assert.ok(listed.items.every((m) => m.versions.length === 1));
    const bounded = await store.listVisible!({ owner: 'bea', org: 'acme', limit: 2 });
    assert.deepEqual([bounded.items.length, bounded.total], [2, 3]);
    // No organisation on the caller: only artifacts that record none, plus their own.
    const orgless = await store.listVisible!({ owner: 'bea', limit: 50 });
    assert.deepEqual(orgless.items.map((m) => m.id), [teamNoOrg.id, mine.id]);
    assert.deepEqual(await store.listVisible!({ owner: 'nobody', org: 'acme', limit: 0 }), { items: [], total: 2 });
    // The kit's own listing is untouched by any of it.
    assert.deepEqual((await store.list('bea')).map((m) => m.id), [mine.id]);
  });

  test(`[${name}] a store without keepsVisibility keeps today's shape: no capability, no listVisible, team refused`, async () => {
    const { deps, store } = await make({ keepsOwnerOrg: true });
    assert.equal('keepsVisibility' in store.capabilities, false);
    assert.equal('listVisible' in store, false);
    await assert.rejects(publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', visibility: 'team' }), /does not keep artifact visibility/);
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
    assert.equal('visibility' in ((await store.get(meta.id)) ?? {}), false);
    await assert.rejects(setArtifactVisibility(deps, { id: meta.id, by: 'alex', visibility: 'team' }), /does not keep artifact visibility/);
  });

  test(`[${name}] the tools work end to end on it: a teammate reads and comments, a stranger cannot`, async () => {
    const { deps } = await make(withVisibility);
    const t = tools({ ...deps, policy: policy() });
    const id = await publish(deps, 'team');
    assert.equal(body(await t.call('artifact_get', { id }, bea)).visibility, 'team');
    const opened = body(await t.call('artifact_comment_add', { id, body: 'hello', quote: 'Pricing' }, bea));
    assert.equal(opened.comment.authorName, 'Bea');
    assert.equal(body(await t.call('artifact_get', { id }, eve)).error, 'forbidden');
    assert.deepEqual(body(await t.call('artifact_list', {}, bea)).artifacts.map((a: { id: string }) => a.id), [id]);
  });
}

test('default store capabilities are exactly what they were, and each flag adds only its own key', () => {
  assert.deepEqual(createMemoryAdapter().store.capabilities, {
    atomicConditionalWrite: true, consistentListings: true, transactionalBodies: false, keepsRuntimeDeclaration: true,
  });
  assert.deepEqual(createMemoryAdapter({ keepsVisibility: true }).store.capabilities, {
    atomicConditionalWrite: true, consistentListings: true, transactionalBodies: false, keepsRuntimeDeclaration: true, keepsVisibility: true,
  });
  assert.equal('listVisible' in createMemoryAdapter().store, false);
});

/* ── an old schema never stores a team artifact as private ─────────────── */

test('supabase: against a schema from before visibility, a team write is refused, and the migration then makes it work', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { readFileSync } = await import('node:fs');
  const { SUPABASE_SCHEMA_SQL } = await import('../src/adapters/supabase/index.ts');
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
  `);
  await db.exec(readFileSync(new URL('./fixtures/schema-v1-supabase.sql', import.meta.url), 'utf8'));
  const client = {
    async rpc(fn: string, args: Record<string, unknown> = {}) {
      const names = Object.keys(args);
      const isJson = (value: unknown) => value !== null && typeof value === 'object';
      const params = names.map((n, i) => `${n} => $${i + 1}${isJson(args[n]) ? '::jsonb' : ''}`);
      const values = names.map((n) => (isJson(args[n]) ? JSON.stringify(args[n]) : args[n]));
      try {
        const result = await db.transaction(async (tx) => {
          await tx.exec('set local role service_role');
          return tx.query(`select public.${fn}(${params.join(', ')}) as result`, values);
        });
        return { data: (result.rows[0] as { result: unknown }).result ?? null, error: null };
      } catch (error) {
        const e = error as { message: string; code?: string };
        return { data: null, error: { message: e.message, ...(e.code ? { code: e.code } : {}) } };
      }
    },
  };
  const adapter = createSupabaseAdapter(client, { keepsVisibility: true });
  const deps: Deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, runtime: runtime() };
  await assert.rejects(publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', visibility: 'team' }), /no artifact visibility yet/);
  const priv = await publishArtifact(deps, { title: 'P', html: PAGE, owner: 'alex' });
  assert.equal('visibility' in priv.meta, false);

  await db.exec(SUPABASE_SCHEMA_SQL);
  const team = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', visibility: 'team' });
  assert.equal((await adapter.store.get(team.meta.id))?.visibility, 'team');
  assert.deepEqual((await adapter.store.listVisible!({ owner: 'bea', limit: 10 })).items.map((m) => m.id), [team.meta.id]);
});
