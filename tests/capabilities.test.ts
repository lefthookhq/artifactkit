/**
 * The capability runtime beyond the Application Queue: levels at the HTTP door, the writer-only
 * `artifact` capability, consent, downloads, comments, the data REST surface, the `artifact_data`
 * MCP tool, the event that drives snapshots, and the channel's own guards.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { publishArtifact, getArtifact } from '../src/application/artifacts.ts';
import { createArtifactTools } from '../src/mcp/tools.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { createCapabilityHost } from '../src/browser/host.ts';
import { installCapabilityBridge } from '../src/browser/cap-bridge.ts';
import { createDownloadsProvider, createPermissionsProvider, createCommentsProvider, createHttpProvider } from '../src/browser/providers/index.ts';
import { CAP_CHANNEL, CAP_REPLY_CHANNEL, STORAGE_CHANNEL } from '../src/browser/protocol.ts';
import { installStorageBridge } from '../src/browser/bridge.ts';
import { PAGE_HTML, flush, frames, openAs, runtimeDeps } from './runtime-harness.ts';

const put = (env: ReturnType<typeof runtimeDeps>, id: string, who: string, level: 'view' | 'interact' | 'admin') =>
  env.adapter.grants.put({ artifactId: id, subject: { kind: 'principal', id: who }, level, createdAt: 't', createdBy: 'u_sean' });

async function make(capabilities: Record<string, unknown>) {
  const env = runtimeDeps();
  const { meta } = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities });
  await put(env, meta.id, 'u_admin', 'admin');
  await put(env, meta.id, 'u_contrib', 'interact');
  await put(env, meta.id, 'u_view', 'view');
  return { env, id: meta.id };
}

const call = (env: ReturnType<typeof runtimeDeps>, method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) =>
  env.api(
    new Request(`https://kit.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

describe('levels at the HTTP door', () => {
  it('the manifest is per viewer: the writer-only artifact capability is absent below admin', async () => {
    const { env, id } = await make({ user: {}, db: {}, self: {}, comments: {}, downloads: {} });
    const names = async (token: string) =>
      ((await (await call(env, 'GET', `/api/artifacts/${id}/cap`, token)).json()) as { manifest: { name: string }[] }).manifest.map((m) => m.name).sort();
    assert.deepEqual(await names('tok_sean'), ['artifact', 'comments', 'db', 'downloads', 'permissions', 'storage', 'user']);
    assert.deepEqual(await names('tok_admin'), ['artifact', 'comments', 'db', 'downloads', 'permissions', 'storage', 'user']);
    assert.deepEqual(await names('tok_contrib'), ['comments', 'db', 'downloads', 'permissions', 'storage', 'user']);
  });

  it('a call to a capability the viewer cannot run is the same 403 as one that was never declared', async () => {
    const { env, id } = await make({ user: {}, db: {}, self: {} });
    const notWriter = await call(env, 'POST', `/api/artifacts/${id}/cap/artifact`, 'tok_contrib', { op: 'publish', args: { html: PAGE_HTML, loadedVersion: 1 } });
    const notDeclared = await call(env, 'POST', `/api/artifacts/${id}/cap/comments`, 'tok_contrib', { op: 'list' });
    assert.equal(notWriter.status, 403);
    assert.equal(notDeclared.status, 403);
    assert.equal(((await notWriter.json()) as { message: string }).message, ((await notDeclared.json()) as { message: string }).message);
  });

  it('serves the same routes under /api/v1', async () => {
    const { env, id } = await make({ user: {} });
    assert.equal((await call(env, 'GET', `/api/v1/artifacts/${id}/cap`, 'tok_view')).status, 200);
  });

  it('an unauthenticated stranger gets 403, not a hint that the artifact exists', async () => {
    const { env, id } = await make({ user: {} });
    assert.equal((await call(env, 'GET', `/api/artifacts/${id}/cap`, null)).status, 403);
  });
});

describe('the artifact capability: the page republishes itself', () => {
  it('an editor publishes against the version their view loaded; a stale view gets conflict with the live version', async () => {
    const { env, id } = await make({ user: {}, self: {} });
    let loaded = 1;
    const ada = await openAs(env, id, { token: 'tok_admin', loadedVersion: () => loaded });
    const self = await ada.claude.use('self');
    assert.ok(self, 'the former name resolves');
    assert.equal(await ada.claude.use('artifact').then((x) => x === self), true, 'self and artifact are one capability');
    const next = PAGE_HTML.replace('Application queue', 'Edited');
    assert.deepEqual(await self.publish(next), { version: '2' });
    assert.match((await getArtifact(env.deps, id)).html, /Edited/);

    // A second open view still thinks it is on version 1.
    await assert.rejects(self.publish(next.replace('Edited', 'Stale')), (e: { code?: string; live?: string }) => e.code === 'conflict' && e.live === '2');
    loaded = 2;
    assert.deepEqual(await self.publish(next.replace('Edited', 'Third')), { version: '3' });

    // Every other open view learns of the winner through the activity cursor.
    const seen: number[] = [];
    const watcher = (await import('../src/browser/providers/activity.ts')).createActivityWatcher({
      fetchEvents: async (after) => (await (await call(env, 'GET', `/api/artifacts/${id}/events?after=${after}`, 'tok_view')).json()) as never,
      loadedVersion: 1,
      onNewVersion: (v) => seen.push(v),
    });
    await watcher.tick();
    assert.deepEqual(seen, [2, 3]);

    assert.equal(await self.edit([]).catch((e: { code: string }) => e.code), 'capability_removed');
    assert.equal(await self.publish({ 'index.html': 'x' } as never).catch((e: { code: string }) => e.code), 'invalid_content');
    ada.close();
  });

  it('refuses a page that is not a complete document, as invalid_content', async () => {
    const { env, id } = await make({ self: {} });
    const ada = await openAs(env, id, { token: 'tok_admin' });
    const self = await ada.claude.use('self');
    await assert.rejects(self.publish('<p>not a document</p>'), (e: { code?: string }) => e.code === 'invalid_content');
    ada.close();
  });
});

describe('user: scopes gate fields', () => {
  it('no scope: an id and unresolved profiles; profile: names and search; email: addresses', async () => {
    for (const [scopes, expectName, expectEmail] of [[undefined, '', null], [['profile'], 'Casey Contributor', null], [['profile', 'email'], 'Casey Contributor', 'casey@example.com']] as const) {
      const { env, id } = await make({ user: scopes ? { scopes } : {} });
      const page = await openAs(env, id, { token: 'tok_contrib' });
      const user = await page.claude.use('user');
      const me = await user.me();
      assert.equal(me.id, 'u_contrib');
      assert.equal(me.name, expectName);
      assert.equal(me.email, expectEmail);
      assert.match(me.avatarUrl, /^data:image\/svg\+xml/, 'always renderable');
      const ps = await user.profiles(['u_sean', 'nobody']);
      assert.deepEqual(Object.keys(ps).sort(), ['nobody', 'u_sean'], 'every id passed gets an entry');
      assert.equal(ps.nobody.name, '');
      assert.equal(ps.u_sean.name, scopes ? 'Olive Owner' : '');
      assert.equal(ps.u_sean.isMe, false);
      const hits = await user.search('vic');
      assert.equal(hits.length, scopes ? 1 : 0);
      page.close();
    }
  });

  it('a page that declared nothing still gets the universal reads, with a null id', async () => {
    const { env, id } = await make({ db: {} });
    const page = await openAs(env, id, { token: 'tok_admin' });
    const user = await page.claude.use('user');
    assert.equal(await user.id(), null);
    assert.equal(await user.canEdit(), true);
    assert.equal(await user.isOwner(), false);
    page.close();
  });
});

describe('db rules from the declaration', () => {
  it('rules narrow who writes where, and can("data.write") reflects the root rule', async () => {
    const { env, id } = await make({ user: {}, db: { rules: [{ path: '', write: 'admin' }, { path: 'data/users/{self}', write: 'interact' }] } });
    const casey = await openAs(env, id, { token: 'tok_contrib' });
    const cdb = await casey.claude.use('db');
    const cuser = await casey.claude.use('user');
    assert.equal(await cuser.can('data.write'), false);
    await assert.rejects(cdb.doc('notes/n1').set({ a: 1 }), (e: { code?: string }) => e.code === 'invalid_argument');
    await cdb.doc('data/users/u_contrib/prefs').set({ ok: true });
    const ada = await openAs(env, id, { token: 'tok_admin' });
    const adb = await ada.claude.use('db');
    await adb.doc('notes/n1').set({ a: 1 });
    assert.deepEqual((await cdb.doc('notes/n1').get()).data(), { a: 1 });
    casey.close();
    ada.close();
  });

  it('acquire is a cooperative lease: busy is a normal result, and the holder can renew', async () => {
    const { env, id } = await make({ user: {}, db: {} });
    const a = await openAs(env, id, { token: 'tok_contrib' });
    const b = await openAs(env, id, { token: 'tok_admin' });
    const da = await a.claude.use('db');
    const dbb = await b.claude.use('db');
    const first = await da.doc('locks/l1').acquire({ holder: 'tab-a', ttlMs: 60_000, data: { who: 'a' } });
    assert.equal(first.acquired, true);
    const busy = await dbb.doc('locks/l1').acquire({ holder: 'tab-b' });
    assert.equal(busy.acquired, false);
    assert.ok(busy.expiresAt);
    assert.equal('holder' in busy, false, 'the platform reveals when, never who');
    assert.equal((await da.doc('locks/l1').acquire({ holder: 'tab-a' })).acquired, true);
    assert.deepEqual((await dbb.doc('locks/l1').get()).data(), { who: 'a' }, 'the lease bookkeeping is not part of the document');
    a.close();
    b.close();
  });
});

describe('the data events never carry a value', () => {
  it('records artifact.data.changed with the path and version', async () => {
    const { env, id } = await make({ db: {} });
    const page = await openAs(env, id, { token: 'tok_contrib' });
    const db = await page.claude.use('db');
    await db.doc('roles/secret').set({ note: 'do not leak' });
    await db.doc('roles/secret').delete();
    const events = ((await (await call(env, 'GET', `/api/artifacts/${id}/events?after=0`, 'tok_contrib')).json()) as { events: { event: Record<string, unknown> }[] }).events
      .map((r) => r.event)
      .filter((e) => e.type === 'artifact.data.changed');
    assert.deepEqual(events.map((e) => [e.path, e.version, e.deleted ?? false]), [['roles/secret', 1, false], ['roles/secret', 0, true]]);
    assert.equal(JSON.stringify(events).includes('do not leak'), false);
    page.close();
  });
});

describe('REST /data and the artifact_data MCP tool', () => {
  it('set, get, update, query, delete and batch over REST, with if_version conflicts', async () => {
    const { env, id } = await make({ db: {} });
    const base = `/api/artifacts/${id}/data`;
    assert.equal((await call(env, 'PUT', `${base}/roles/r1`, 'tok_sean', { data: { n: 1, a: { b: 1 } } })).status, 200);
    const got = (await (await call(env, 'GET', `${base}/roles/r1`, 'tok_sean')).json()) as { data: unknown; version: number };
    assert.deepEqual(got.data, { n: 1, a: { b: 1 } });
    assert.equal((await call(env, 'PATCH', `${base}/roles/r1`, 'tok_sean', { data: { a: { c: 2 } }, ifVersion: got.version })).status, 200);
    const stale = await call(env, 'PATCH', `${base}/roles/r1`, 'tok_sean', { data: { n: 9 }, ifVersion: got.version });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as { currentVersion: number }).currentVersion, 2);
    await call(env, 'PUT', `${base}/roles/r2`, 'tok_sean', { data: { n: 5 } });
    const q = (await (await call(env, 'GET', `${base}/roles?where=${encodeURIComponent(JSON.stringify([{ field: 'n', op: '>', value: 1 }]))}&orderBy=n&dir=desc`, 'tok_sean')).json()) as { docs: { id: string }[] };
    assert.deepEqual(q.docs.map((d) => d.id), ['r2']);
    const batch = await call(env, 'POST', base, 'tok_sean', { ops: [{ op: 'set', path: 'roles/r3', data: { n: 3 } }, { op: 'delete', path: 'roles/r2' }] });
    assert.deepEqual(((await batch.json()) as { applied: number }).applied, 2);
    const bad = await call(env, 'POST', base, 'tok_sean', { ops: [{ op: 'set', path: 'roles/r4', data: { n: 4 } }, { op: 'update', path: 'roles/missing', data: { n: 1 } }] });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { opIndex: number }).opIndex, 1);
    assert.equal((await call(env, 'GET', `${base}/roles/r4`, 'tok_sean')).status, 404, 'a bad operation applies nothing');
    assert.equal((await call(env, 'DELETE', `${base}/roles/r3`, 'tok_sean')).status, 200);
    assert.equal((await call(env, 'GET', `${base}/roles`, 'tok_view')).status, 200, 'a viewer reads');
    assert.equal((await call(env, 'PUT', `${base}/roles/x`, 'tok_view', { data: {} })).status, 400, 'a viewer does not write');
  });

  it('as_level narrows and never raises', async () => {
    const { env, id } = await make({ db: {} });
    const base = `/api/artifacts/${id}/data`;
    assert.equal((await call(env, 'PUT', `${base}/roles/a?as_level=view`, 'tok_sean', { data: { n: 1 } })).status, 400);
    assert.equal((await call(env, 'PUT', `${base}/roles/a?as_level=interact`, 'tok_sean', { data: { n: 1 } })).status, 200);
    // A viewer asking for owner is still a viewer.
    assert.equal((await call(env, 'PUT', `${base}/roles/b?as_level=owner`, 'tok_view', { data: { n: 1 } })).status, 400);
    assert.equal((await call(env, 'GET', `${base}/roles/a?as_level=banana`, 'tok_sean')).status, 400);
  });

  it('artifact_data mirrors ArtifactData: get, list, query, set, update, str_replace, delete, batch, if_version, out_dir', async () => {
    const { env, id } = await make({ db: {} });
    const tools = createArtifactTools(env.deps, { auth: anonymousAuth('u_sean') });
    assert.ok(tools.specs.some((s) => s.name === 'artifact_data'));
    const run = async (args: Record<string, unknown>) => {
      const r = await tools.call('artifact_data', { id, ...args });
      return { error: r.isError === true, body: JSON.parse(r.content[0]?.text ?? 'null') as Record<string, any> };
    };
    assert.equal((await run({ action: 'set', collection: 'notes', doc_id: 'n1', data: { text: 'hello world', tags: ['a'] } })).body.version, 1);
    assert.equal((await run({ action: 'get', collection: 'notes', doc_id: 'n1' })).body.data.text, 'hello world');
    assert.equal((await run({ action: 'update', path: 'notes/n1', data: { tags: { __delete__: true }, extra: 1 } })).body.version, 2);
    assert.equal((await run({ action: 'str_replace', path: 'notes/n1', field: 'text', old_str: 'world', new_str: 'there' })).body.version, 3);
    assert.equal((await run({ action: 'get', path: 'notes/n1' })).body.data.text, 'hello there');
    const stale = await run({ action: 'set', path: 'notes/n1', data: { text: 'x' }, if_version: 1 });
    assert.equal(stale.error, true);
    assert.equal(stale.body.error, 'conflict');
    assert.equal(stale.body.currentVersion, 3);
    assert.equal((await run({ action: 'set', path: 'notes/n1', data: { text: 'x' }, if_version: null })).error, true, 'create-only on an existing doc');
    assert.equal((await run({ action: 'str_replace', path: 'notes/n1', field: 'text', old_str: 'zzz', new_str: '' })).error, true);
    assert.equal((await run({ action: 'batch', ops: [{ op: 'set', path: 'notes/n2', data: { text: 'b' } }, { op: 'set', path: 'notes/n3', data: { text: 'c' } }] })).body.applied, 2);
    assert.equal((await run({ action: 'list', collection: 'notes' })).body.docs.length, 3);
    assert.deepEqual((await run({ action: 'query', collection: 'notes', query: { where: [{ field: 'text', op: '==', value: 'b' }] } })).body.docs.map((d: any) => d.id), ['n2']);
    const { mkdtemp, readFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'ak-out-'));
    const saved = await run({ action: 'list', collection: 'notes', out_dir: dir });
    assert.equal(saved.body.count, 3);
    assert.equal(JSON.parse(await readFile(saved.body.saved, 'utf8')).docs.length, 3);
    assert.equal((await run({ action: 'delete', path: 'notes/n3' })).body.deleted, true);
    assert.equal((await run({ action: 'set', path: 'notes/n9', data: { a: 1 }, as_level: 'view' })).error, true, 'as_level view cannot write');
    assert.equal((await run({ action: 'frobnicate' })).error, true);
  });

  it('artifact_publish and artifact_update carry capabilities with the three gestures, and report them', async () => {
    const env = runtimeDeps();
    const tools = createArtifactTools(env.deps, { auth: anonymousAuth('u_sean') });
    const text = async (name: string, args: Record<string, unknown>) => {
      const r = await tools.call(name, args);
      return { error: r.isError === true, body: JSON.parse(r.content[0]?.text ?? 'null') as Record<string, any> };
    };
    const created = await text('artifact_publish', { title: 'T', html: PAGE_HTML, capabilities: { db: {}, self: {} }, contract: 'latest' });
    assert.deepEqual(Object.keys(created.body.capabilities).sort(), ['artifact', 'db']);
    assert.equal(created.body.contract, 'claude-0.2.75');
    const kept = await text('artifact_update', { id: created.body.id, expectedVersion: 1, title: 'T2' });
    assert.deepEqual(Object.keys(kept.body.capabilities).sort(), ['artifact', 'db']);
    // A title alone is a metadata-only change: the version does not move.
    const bad = await text('artifact_update', { id: created.body.id, expectedVersion: 1, capabilities: { dbb: {} } });
    assert.equal(bad.error, true);
    assert.match(bad.body.message, /Did you mean "db"/);
    const cleared = await text('artifact_update', { id: created.body.id, expectedVersion: 1, capabilities: {} });
    assert.deepEqual(cleared.body.capabilities, {});
    const listed = await text('artifact_list', {});
    assert.deepEqual(listed.body.artifacts[0].capabilities, {});
  });
});

describe('permissions, downloads and comments', () => {
  it('permissions: states, a batched request recorded per viewer, and a refusal that is final for the load', async () => {
    const { env, id } = await make({ user: {}, db: {}, downloads: {} });
    const asked: string[][] = [];
    const page = await openAs(env, id, {
      token: 'tok_contrib',
      wrap: (name, inner) =>
        name === 'permissions'
          ? createPermissionsProvider(inner, {
              ask: async (names) => {
                asked.push([...names]);
                return Object.fromEntries(names.map((n) => [n, n !== 'downloads']));
              },
            })
          : inner,
    });
    const perms = await page.claude.use('permissions');
    assert.equal(await perms.state('db'), 'granted');
    assert.equal(await perms.state('comments'), 'unavailable', 'undeclared and unavailable are one bucket');
    assert.equal(await perms.state('banana'), 'unavailable');
    assert.deepEqual(asked, [], 'state() never prompts');
    assert.equal((await perms.request(['db']))['db'], 'granted');
    assert.deepEqual(asked, [], 'already granted is never re-asked');
    await assert.rejects(perms.manage(), (e: { code?: string }) => e.code === 'unavailable');
    page.close();
  });

  it('permissions: a deployment that requires consent reads prompt, asks once, and records the answer', async () => {
    const { env, id } = await make({ user: {}, db: {}, downloads: {} });
    // A second service instance sharing the same stores, with consent required for db and downloads.
    const strict = (await import('../src/http/api.ts')).createApiHandler({ deps: env.deps, auth: anonymousAuth('u_sean'), capabilities: { consentRequired: ['db', 'downloads'] } });
    const strictEnv = { ...env, api: strict };
    const asked: string[][] = [];
    const page = await openAs(strictEnv, id, {
      token: 'tok_contrib',
      wrap: (name, inner) =>
        name === 'permissions'
          ? createPermissionsProvider(inner, { ask: async (names) => (asked.push([...names]), Object.fromEntries(names.map((n) => [n, n !== 'downloads']))) })
          : inner,
    });
    const perms = await page.claude.use('permissions');
    assert.equal(await perms.state('db'), 'prompt');
    const after = await perms.request();
    assert.deepEqual(asked, [['db', 'downloads']], 'one batched dialog');
    assert.equal(after.db, 'granted');
    assert.equal(after.downloads, 'denied');
    assert.deepEqual((await perms.request(['downloads'])).downloads, 'denied');
    assert.equal(asked.length, 1, 'a no is final for the page load: no second dialog');
    page.close();
    // The record persists for the viewer on the next load.
    const again = await openAs(strictEnv, id, { token: 'tok_contrib' });
    assert.equal(await (await again.claude.use('permissions')).state('db'), 'granted');
    again.close();
  });

  it('downloads: the viewer confirms the final name; bad extensions, declines and double prompts are refused', async () => {
    const { env, id } = await make({ downloads: {} });
    const saved: { filename: string; data: unknown }[] = [];
    let release: (v: boolean) => void = () => {};
    const offers: { filename: string; bytes: number }[] = [];
    const page = await openAs(env, id, {
      token: 'tok_contrib',
      providers: {
        downloads: createDownloadsProvider({
          confirm: (offer) => (offers.push(offer), new Promise<boolean>((resolve) => (release = resolve))),
          save: (file) => void saved.push(file),
        }),
      },
    });
    const downloads = await page.claude.use('downloads');
    const first = downloads.save({ filename: '  my​  report.csv ', data: 'a,b\n1,2' });
    await flush();
    assert.deepEqual(offers, [{ filename: 'my report.csv', bytes: 7 }], 'sanitised, with the final name and size');
    await assert.rejects(downloads.save({ filename: 'x.txt', data: 'y' }), (e: { code?: string }) => e.code === 'rate_limited');
    release(true);
    assert.deepEqual(await first, { status: 'saved' });
    assert.equal(saved[0]?.filename, 'my report.csv');
    await assert.rejects(downloads.save({ filename: 'virus.exe', data: 'MZ' }), (e: { code?: string }) => e.code === 'rejected_extension');
    await assert.rejects(downloads.save({ filename: 'a.txt', data: '' }), (e: { code?: string }) => e.code === 'bad_request');
    const declined = downloads.save({ filename: 'a.txt', data: 'hi' });
    await flush();
    release(false);
    await assert.rejects(declined, (e: { code?: string }) => e.code === 'declined');
    assert.equal(saved.length, 1);
    page.close();
  });

  it('comments: composer_only may open the composer but cannot write a comment; a full grant can', async () => {
    for (const [config, canWrite] of [[{ composer_only: true }, false], [{}, true]] as const) {
      const { env, id } = await make({ comments: config });
      const opened: unknown[] = [];
      const page = await openAs(env, id, {
        token: 'tok_contrib',
        wrap: (name, inner) => (name === 'comments' ? createCommentsProvider(inner, { openComposer: async (r) => (opened.push(r), true) }) : inner),
      });
      const comments = await page.claude.use('comments');
      const el = { tagName: 'P', id: 'intro', parentElement: null, getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 40 }) };
      assert.deepEqual(await comments.openComposer({ element: el }), { opened: true });
      assert.deepEqual((opened[0] as { anchor: unknown }).anchor, { path: '#intro', x: 60, y: 40 });
      assert.equal(await comments.canSendToClaude(), 'off');
      const attempt = comments.create({ anchor: { path: '#intro', x: 1, y: 1 }, text: 'hi' });
      if (canWrite) assert.ok((await attempt).threadId);
      else await assert.rejects(attempt, (e: { code?: string }) => e.code === 'invalid');
      await assert.rejects(comments.sendToClaude({ anchor: { path: 'p', x: 0, y: 0 }, text: 't' }), (e: { code?: string }) => e.code === 'claude_unavailable');
      page.close();
    }
  });
});

describe('the one channel and its guards', () => {
  it('accepts a request only from the frame it mounted and ignores other channels', async () => {
    let calls = 0;
    const host = createCapabilityHost({ frame: () => ({ postMessage: () => {} }), providers: { x: { call: async () => (calls++, null) } }, manifest: () => [] });
    host.onMessage({ data: { channel: CAP_CHANNEL, token: 't', id: 'c1', cap: 'x', op: 'go' }, source: { postMessage: () => {} } } as unknown as MessageEvent);
    host.onMessage({ data: { hello: 'world' }, source: null } as unknown as MessageEvent);
    await flush();
    assert.equal(calls, 0);
  });

  it('the bridge ignores a reply from a sibling window or carrying another install\'s token, and times out', async () => {
    const view = {
      parent: { postMessage: () => {} },
      addEventListener: (_: string, fn: (e: MessageEvent) => void) => ((view as any).fn = fn),
      removeEventListener: () => {},
    } as any;
    const bridge = installCapabilityBridge({ view, token: 'tok-A', timeoutMs: 40 });
    const pending = bridge.call('db', 'get', { path: 'a/b' });
    view.fn({ data: { channel: CAP_REPLY_CHANNEL, token: 'tok-A', id: 'c1', ok: true, result: 'forged' }, source: { postMessage() {} } });
    view.fn({ data: { channel: CAP_REPLY_CHANNEL, token: 'tok-B', id: 'c1', ok: true, result: 'forged' }, source: view.parent });
    await assert.rejects(pending, (e: { code?: string }) => e.code === 'timeout');
    bridge.dispose();
  });

  it('caps a view at 64 subscriptions: the 65th is resource_exhausted', async () => {
    const { env, id } = await make({ db: {} });
    const page = await openAs(env, id, { token: 'tok_contrib' });
    const db = await page.claude.use('db');
    const errors: { code: string }[] = [];
    for (let i = 0; i < 65; i++) db.collection('roles').onSnapshot(() => {}, (e: { code: string }) => errors.push(e));
    await flush(12);
    assert.deepEqual(errors.map((e) => e.code), ['resource_exhausted']);
    page.close();
  });

  it('the old storage channel is still answered by the new host (and the old bridge still works)', async () => {
    const { env, id } = await make({ user: {} });
    const http = { artifactId: id, fetch: (async (url: string, init: RequestInit) => env.api(new Request(`https://kit.test${url}`, init))) as unknown as typeof fetch, headers: () => ({ authorization: 'Bearer tok_contrib' }) };
    // The legacy `artifactkit.storage` request carries fields at the top level; the host maps them to storage args.
    let host!: ReturnType<typeof createCapabilityHost>;
    const w = frames(() => host);
    host = createCapabilityHost({ frame: () => w.frameProxy, providers: { storage: createHttpProvider('storage', http) }, manifest: () => [{ name: 'storage' }] });
    const bridge = installStorageBridge({ view: w.view, timeoutMs: 500 });
    await bridge.storage.set('k', 'v');
    assert.equal((await bridge.storage.get('k'))?.value, 'v');
    assert.equal(STORAGE_CHANNEL, 'artifactkit.storage');
    bridge.dispose();
  });
});
