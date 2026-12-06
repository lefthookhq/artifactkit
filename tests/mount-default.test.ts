/**
 * `mountCapabilities` with nothing but the defaults (review round 2): the activity poll must use the
 * viewer's own credential, failures must be visible, binary and chrome-only capabilities must not be
 * wired to a raw HTTP proxy that cannot serve them. A REAL page window, bridge, host, providers and API
 * handler over the memory store; only `postMessage` between the two windows is simulated.
 */

import { describe, it, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { pgliteDb, supabaseDb } from './helpers.ts';
import type { EventLog } from '../src/ports/index.ts';
import { createMemoryDirectory } from '../src/adapters/memory/directory.ts';
import { collectingEvents, nodeRuntime } from '../src/adapters/runtime/node.ts';
import { deleteArtifact, publishArtifact, shareArtifact, unshareArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { createAssetsModule } from '../src/application/capabilities/assets.ts';
import { createEventService } from '../src/application/events.ts';
import { installClaudeCompat } from '../src/browser/compat.ts';
import { mountCapabilities, type MountOptions } from '../src/browser/mount.ts';
import { createDownloadsProvider } from '../src/browser/providers/downloads.ts';
import { createApiHandler } from '../src/http/api.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { PAGE_HTML, PEOPLE, TOKENS, flush } from './runtime-harness.ts';

type Listener = (event: MessageEvent) => void;

/** An API whose own tokens are NOT the viewers' (so `/events` under the API policy would refuse a viewer). */
function makeEnv() {
  const adapter = createMemoryAdapter();
  const seen = collectingEvents();
  const log = createEventService({ log: adapter.events, clock: { now: () => new Date() }, downstream: seen });
  const directory = createMemoryDirectory({ people: PEOPLE, tokens: TOKENS });
  const deps: Deps = {
    store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, state: adapter.state, events: log,
    caps: { grants: adapter.grants, docs: adapter.docs, directory, assets: adapter.assets },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events: log }),
  };
  const api = createApiHandler({ deps, auth: bearerAuth({ tok_api_only: 'u_sean' }), baseUrl: 'https://kit.test', capabilities: { modules: [createAssetsModule()] } });
  return { deps, adapter, api };
}
type Env = ReturnType<typeof makeEnv>;

const grant = (env: Env, id: string, who: string, level: 'view' | 'interact' | 'admin') =>
  env.adapter.grants.put({ artifactId: id, subject: { kind: 'principal', id: who }, level, createdAt: 't', createdBy: 'u_sean' });

async function publish(env: Env, capabilities: Record<string, unknown>) {
  const { meta } = await publishArtifact(env.deps, { title: 'Mounted', html: PAGE_HTML, owner: 'u_sean', capabilities });
  await grant(env, meta.id, 'u_view', 'view');
  await grant(env, meta.id, 'u_admin', 'admin');
  return meta;
}

async function mount(env: Pick<Env, 'api'>, artifactId: string, options: { token?: () => string | undefined; shareToken?: string } & Partial<MountOptions> = {}) {
  const chromeListeners: Listener[] = [];
  const pageListeners: Listener[] = [];
  const target = {
    addEventListener: (_t: 'message', fn: Listener) => void chromeListeners.push(fn),
    removeEventListener: (_t: 'message', fn: Listener) => void chromeListeners.splice(chromeListeners.indexOf(fn), 1),
  };
  const frameProxy = { postMessage: (message: unknown) => queueMicrotask(() => pageListeners.forEach((fn) => fn({ data: message, source: chromeProxy } as unknown as MessageEvent))) };
  const chromeProxy = { postMessage: (message: unknown) => queueMicrotask(() => chromeListeners.forEach((fn) => fn({ data: message, source: frameProxy } as unknown as MessageEvent))) };
  const view = {
    parent: chromeProxy,
    addEventListener: (_t: string, fn: Listener) => void pageListeners.push(fn),
    removeEventListener: () => {},
    postMessage: () => {},
  } as unknown as Window & typeof globalThis;

  const { token, shareToken, ...rest } = options;
  const chrome = await mountCapabilities({
    frame: { contentWindow: frameProxy },
    artifactId,
    baseUrl: 'https://kit.test',
    fetch: (async (url: string, init: RequestInit) => env.api(new Request(url, init))) as unknown as typeof fetch,
    headers: () => ({
      ...(token?.() ? { authorization: `Bearer ${token()}` } : {}),
      ...(shareToken ? { 'x-artifactkit-share': shareToken } : {}),
    }),
    loadedVersion: 1,
    pollMs: 60_000,
    target,
    ...rest,
  });
  const compat = installClaudeCompat({ view, timeoutMs: 1500 });
  return {
    chrome,
    claude: compat.claude as unknown as { use(name: string): Promise<any> },
    close() {
      compat.dispose();
      chrome.dispose();
    },
  };
}

const dataPaths = (events: { type?: string; path?: string }[]) => events.filter((e) => e.type === 'artifact.data.changed').map((e) => e.path);

const call = (env: Env, method: string, path: string, token: string, body?: unknown) =>
  env.api(new Request(`https://kit.test${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));

describe('the activity poll uses the viewer, not the API credential', () => {
  it('a PrincipalDirectory viewer receives data events although the API policy knows only another token', async () => {
    const env = makeEnv();
    const meta = await publish(env, { db: {} });
    const m = await mount(env, meta.id, { token: () => 'tok_view' });
    const got: { type?: string; path?: string }[] = [];
    m.chrome.activity.on((record) => got.push(record.event));
    await call(env, 'PUT', `/api/artifacts/${meta.id}/data/roles/r1`, 'tok_sean', { data: { status: 'applied' } });
    await m.chrome.activity.tick();
    assert.deepEqual(dataPaths(got), ['roles/r1'], 'the viewer was told something changed');
    m.close();
  });

  it('a db watch refreshes from the poll for such a viewer', async () => {
    const env = makeEnv();
    const meta = await publish(env, { db: {} });
    const m = await mount(env, meta.id, { token: () => 'tok_view' });
    const db = await m.claude.use('db');
    const seen: unknown[] = [];
    const stop = db.collection('roles').onSnapshot((snap: { docs: { id: string }[] }) => seen.push(snap.docs.map((d) => d.id)));
    await flush();
    await call(env, 'PUT', `/api/artifacts/${meta.id}/data/roles/r1`, 'tok_sean', { data: { n: 1 } });
    await m.chrome.activity.tick();
    await flush();
    assert.deepEqual(seen.at(-1), ['r1']);
    stop();
    m.close();
  });

  it('a share-link visitor with no session polls with the share token, and hears of a newer version but not of data it cannot read', async () => {
    const env = makeEnv();
    const meta = await publish(env, { db: {} });
    const shared = await shareArtifact(env.deps, { id: meta.id, by: 'u_sean' });
    const versions: number[] = [];
    const m = await mount(env, meta.id, { shareToken: shared.token, onNewVersion: (v) => versions.push(v) });
    const got: { type?: string; path?: string }[] = [];
    m.chrome.activity.on((record) => got.push(record.event));
    await call(env, 'PUT', `/api/artifacts/${meta.id}/data/roles/r2`, 'tok_sean', { data: { n: 1 } });
    await updateArtifact(env.deps, { id: meta.id, by: 'u_sean', expectedVersion: 1, html: PAGE_HTML.replace('queue', 'queue v2') });
    await m.chrome.activity.tick();
    assert.deepEqual(versions, [2]);
    assert.deepEqual(dataPaths(got), [], 'an anonymous visitor has no data, so none is announced');
    m.close();
  });

  it('shows a viewer only what they could read: no actor ids, no views, nothing from another person\'s private subtree', async () => {
    const env = makeEnv();
    const meta = await publish(env, { db: {} });
    const m = await mount(env, meta.id, { token: () => 'tok_view' });
    const got: { type: string; path?: string; by?: unknown }[] = [];
    m.chrome.activity.on((record) => got.push(record.event as never));
    await call(env, 'PUT', `/api/artifacts/${meta.id}/data/data/users/u_sean/profile`, 'tok_sean', { data: { secret: 1 } });
    await call(env, 'PUT', `/api/artifacts/${meta.id}/data/roles/r1`, 'tok_sean', { data: { n: 1 } });
    await m.chrome.activity.tick();
    assert.deepEqual(dataPaths(got), ['roles/r1'], 'the private path is not even named');
    assert.ok(got.every((e) => e.by === undefined), 'who edited is not shown to a viewer');
    assert.ok(!got.some((e) => e.type === 'artifact.viewed' || e.type === 'artifact.shared'), 'only kinds a page reacts to');
    m.close();
  });

  it('keeps advancing when a whole page of events is not for this viewer', async () => {
    const env = makeEnv();
    const meta = await publish(env, { db: {} });
    const m = await mount(env, meta.id, { token: () => 'tok_view' });
    const got: string[] = [];
    m.chrome.activity.on((record) => record.event.type === 'artifact.data.changed' && got.push(record.event.path as string));
    for (let i = 0; i < 6; i++) await call(env, 'PUT', `/api/artifacts/${meta.id}/data/data/users/u_sean/p${i}`, 'tok_sean', { data: { i } });
    await call(env, 'PUT', `/api/artifacts/${meta.id}/data/roles/last`, 'tok_sean', { data: { n: 1 } });
    await m.chrome.activity.tick();
    assert.deepEqual(got, ['roles/last']);
    m.close();
  });

  it('a viewer with no access gets a refusal, and it is visible instead of an empty poll', async () => {
    const env = makeEnv();
    const meta = await publish(env, { db: {} });
    let token: string | undefined = 'tok_view';
    const errors: { auth: boolean; status?: number; code: string }[] = [];
    let recovered = 0;
    const m = await mount(env, meta.id, { token: () => token, onActivityError: (e) => errors.push(e), onActivityRecovered: () => void (recovered += 1) });
    await m.chrome.activity.tick();
    assert.equal(m.chrome.activity.state().status, 'ok');
    token = undefined; // the session lapsed
    await m.chrome.activity.tick();
    await m.chrome.activity.tick();
    assert.equal(errors.length, 1, 'reported once per failing streak, not every 2 s');
    assert.equal(errors[0]?.auth, true);
    assert.ok(errors[0]?.status === 401 || errors[0]?.status === 403);
    assert.equal(m.chrome.activity.state().status, 'error');
    token = 'tok_view';
    await m.chrome.activity.tick();
    assert.equal(m.chrome.activity.state().status, 'ok');
    assert.equal(recovered, 1);
    m.close();
  });

  it('a viewer of an artifact that was deleted reads as an error, not as "nothing happened"', async () => {
    const env = makeEnv();
    const meta = await publish(env, { db: {} });
    const errors: { code: string }[] = [];
    const m = await mount(env, meta.id, { token: () => 'tok_view', onActivityError: (e) => errors.push(e) });
    await deleteArtifact(env.deps, { id: meta.id, by: 'u_sean' });
    await m.chrome.activity.tick();
    assert.equal(errors.length, 1);
    m.close();
  });
});

describe('the default mount wires only what it can serve', () => {
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

  it('assets: an upload (bytes) reaches the server as base64 through the default mount', async () => {
    const env = makeEnv();
    const meta = await publish(env, { assets: {}, db: {} });
    const m = await mount(env, meta.id, { token: () => 'tok_sean' });
    const assets = await m.claude.use('assets');
    assert.ok(assets, 'owner gets the namespace');
    const uploaded = await assets.upload(new Blob([PNG], { type: 'image/png' }));
    assert.equal(uploaded.contentType, 'image/png');
    assert.equal(uploaded.sizeBytes, PNG.length);
    const listed = await assets.list();
    assert.equal(listed.assets.length, 1);
    m.close();
  });

  it('chrome-only capabilities are not advertised, and read as null, unless the chrome supplied them', async () => {
    const env = makeEnv();
    const meta = await publish(env, { db: {}, downloads: {}, dictation: {} });
    const bare = await mount(env, meta.id, { token: () => 'tok_sean' });
    assert.ok(!bare.chrome.manifest.some((e) => e.name === 'downloads' || e.name === 'dictation'), JSON.stringify(bare.chrome.manifest));
    assert.equal(await bare.claude.use('downloads'), null);
    assert.equal(await bare.claude.use('dictation'), null);
    assert.ok(await bare.claude.use('db'), 'what the server can serve is still there');
    bare.close();

    const saved: string[] = [];
    const supplied = await mount(env, meta.id, {
      token: () => 'tok_sean',
      providers: { downloads: createDownloadsProvider({ confirm: async () => true, save: (file) => void saved.push(file.filename) }) },
    });
    assert.ok(supplied.chrome.manifest.some((e) => e.name === 'downloads'));
    const downloads = await supplied.claude.use('downloads');
    assert.ok(downloads, 'a real provider makes the namespace real');
    assert.ok(!supplied.chrome.manifest.some((e) => e.name === 'dictation'), 'still not advertised: nobody supplied it');
    supplied.close();
  });
});

type LiveStores = Pick<ReturnType<typeof createMemoryAdapter>, 'store' | 'bodies' | 'comments' | 'docs' | 'grants'> & { events: EventLog };
const liveFixtures: Record<string, (t: TestContext) => Promise<() => LiveStores>> = {
  async memory() {
    const stores = createMemoryAdapter();
    return () => stores;
  },
  async filesystem(t) {
    const root = await mkdtemp(join(tmpdir(), 'artifactkit-live-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    return () => createFsAdapter(root);
  },
  async Postgres(t) {
    const { pool, db } = await pgliteDb();
    t.after(() => db.close());
    return () => createPostgresAdapter(pool);
  },
  async Supabase(t) {
    const { client, db } = await supabaseDb();
    t.after(() => db.close());
    return () => createSupabaseAdapter(client);
  },
};

function liveHost(stores: LiveStores) {
  const deps: Deps = {
    store: stores.store, bodies: stores.bodies, comments: stores.comments,
    caps: { docs: stores.docs, grants: stores.grants, directory: createMemoryDirectory({ people: PEOPLE, tokens: TOKENS }) },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }),
  };
  return { deps, api: createApiHandler({ deps, auth: bearerAuth(TOKENS), baseUrl: 'https://kit.test' }) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('two independently mounted viewers', () => {
  for (const [name, setup] of Object.entries(liveFixtures)) {
    it(name + ' delivers db and comment changes and detects withdrawn access on the next poll', { timeout: 20_000 }, async (t) => {
      const stores = await setup(t);
      const writerStores = stores();
      const writer = liveHost(writerStores);
      const reader = liveHost(stores());
      const { meta } = await publishArtifact(writer.deps, { owner: 'u_sean', title: 'Shared workspace', html: PAGE_HTML, capabilities: { db: {}, comments: {} } });
      const subject = { kind: 'principal', id: 'u_view' } as const;
      await writerStores.grants.put({ artifactId: meta.id, subject, level: 'view', createdBy: 'u_sean', createdAt: new Date().toISOString() });
      const a = await mount(writer, meta.id, { token: () => 'tok_sean' });
      t.after(() => a.close());
      const b = await mount(reader, meta.id, { token: () => 'tok_view', pollMs: 30 });
      t.after(() => b.close());

      const db = await b.claude.use('db');
      assert.equal(db.live, true);
      const snapshots: string[][] = [];
      const ready = deferred<void>();
      const delivered = deferred<void>();
      const stopped = deferred<string>();
      const stop = db.collection('notes').onSnapshot((snap: { docs: { id: string }[] }) => {
        const ids = snap.docs.map(doc => doc.id);
        snapshots.push(ids);
        if (ids.includes('draft')) delivered.resolve();
        else ready.resolve();
      }, (error: { code: string }) => stopped.resolve(error.code));
      t.after(stop);
      await ready.promise;
      await (await a.claude.use('db')).doc('notes/draft').set({ title: 'Draft' });
      await delivered.promise;

      const comment = deferred<void>();
      const off = b.chrome.activity.on(({ event }) => {
        if (event.type === 'comment.thread.created') {
          assert.deepEqual(event, { type: 'comment.thread.created' });
          comment.resolve();
        }
      });
      t.after(off);
      await (await a.claude.use('comments')).create({ anchor: { path: 'p', x: 1, y: 1 }, text: 'Review this' });
      await comment.promise;
      const base = 'https://kit.test/api/artifacts/' + meta.id;
      const headers = { authorization: 'Bearer tok_view', 'content-type': 'application/json' };
      const threads = await reader.api(new Request(base + '/cap/comments', { method: 'POST', headers, body: JSON.stringify({ op: 'list' }) }));
      assert.match(await threads.text(), /Review this/);
      assert.equal((await reader.api(new Request(base + '/events', { headers }))).status, 403);

      await writerStores.grants.remove(meta.id, subject);
      assert.equal(await stopped.promise, 'revoked');
      assert.deepEqual(snapshots.at(-1), ['draft']);
      assert.equal((await reader.api(new Request(base + '/cap/events', { headers }))).status, 403);
    });
  }

  it('a host without a cursor reports db.live false and still serves the initial snapshot', async (t) => {
    const stores = createMemoryAdapter();
    const offline = { ...stores, store: { ...stores.store } };
    delete offline.store.mutationLog;
    delete offline.store.defaultEventLog;
    const host = liveHost(offline);
    const { meta } = await publishArtifact(host.deps, { owner: 'u_sean', title: 'Offline', html: PAGE_HTML, capabilities: { db: {} } });
    const m = await mount(host, meta.id, { token: () => 'tok_sean' });
    t.after(() => m.close());
    const db = await m.claude.use('db');
    assert.equal(db.live, false);
    const snapshot = deferred<boolean>();
    const stop = db.doc('notes/missing').onSnapshot((doc: { exists: boolean }) => snapshot.resolve(doc.exists));
    t.after(stop);
    assert.equal(await snapshot.promise, false);
    await m.chrome.activity.tick();
    assert.equal(m.chrome.activity.state().status, 'error');
  });
});

it('a legacy manifest leaves live unconfirmed and preserves working snapshots', async (t) => {
  const env = makeEnv();
  const meta = await publish(env, { db: {} });
  const m = await mount(env, meta.id, { token: () => 'tok_view', fetch: async (url, init) => {
    const request = new Request(url, init);
    const response = await env.api(request);
    if (!new URL(request.url).pathname.endsWith('/cap')) return response;
    const body = await response.json() as { manifest: { live?: boolean }[] };
    for (const entry of body.manifest) delete entry.live;
    return Response.json(body);
  } });
  t.after(() => m.close());
  const db = await m.claude.use('db');
  assert.equal(db.live, false);
  const changed = deferred<string>();
  const initial = deferred<void>();
  t.after(db.doc('notes/draft').onSnapshot((doc: { exists: boolean; data(): { text: string } }) => {
    if (doc.exists) changed.resolve(doc.data().text);
    else initial.resolve();
  }));
  await initial.promise;
  await call(env, 'PUT', `/api/artifacts/${meta.id}/data/notes/draft`, 'tok_sean', { data: { text: 'updated' } });
  await m.chrome.activity.tick();
  assert.equal(await changed.promise, 'updated');
});

it('rechecks share access when a long poll completes', async () => {
  const env = makeEnv();
  const meta = await publish(env, { db: {}, comments: {} });
  const shared = await shareArtifact(env.deps, { id: meta.id, by: 'u_sean' });
  const waiting = deferred<void>();
  const finish = deferred<void>();
  const api = createApiHandler({ deps: { ...env.deps, events: {
    since: async () => ({ events: [], cursor: 0 }),
    waitFor: async () => {
      waiting.resolve();
      await finish.promise;
      return { events: [], cursor: 1 };
    },
  } }, auth: bearerAuth({ tok_api_only: 'u_sean' }), baseUrl: 'https://kit.test' });
  const request = api(new Request(`https://kit.test/api/artifacts/${meta.id}/cap/events?wait=2`, { headers: { 'x-artifactkit-share': shared.token } }));
  await waiting.promise;
  await unshareArtifact(env.deps, { id: meta.id, by: 'u_sean' });
  finish.resolve();
  assert.equal((await request).status, 403);
});
