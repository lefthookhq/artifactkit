/**
 * `assets` and `files` end to end (ADR 0005, Tier 2): a page script in a fake window talks to the REAL
 * bridge, capability host and providers, which call the REAL API and blob handlers over a REAL (memory)
 * store. Only `postMessage` between the two windows is simulated. Levels, publish-time gates, the HTTP
 * blob route, events and the download confirmation path are all exercised through that stack.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFileSourceRegistry, levelAuthorizer, principalAuthorizer } from '../src/adapters/files/authorizers.ts';
import { createMemoryFileSource } from '../src/adapters/files/memory.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createMemoryDirectory } from '../src/adapters/memory/directory.ts';
import { collectingEvents, nodeRuntime } from '../src/adapters/runtime/node.ts';
import { createAssetService } from '../src/application/assets.ts';
import { deleteArtifact, mintViewToken, publishArtifact, shareArtifact, unshareArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { createAssetsModule, type AssetsModuleOptions } from '../src/application/capabilities/assets.ts';
import { filesModule } from '../src/application/capabilities/files.ts';
import { createEventService } from '../src/application/events.ts';
import { referencedAssetIds } from '../src/domain/assets/assets.ts';
import { createAssetsProvider } from '../src/browser/providers/assets.ts';
import { createFilesProvider, type FilesProviderOptions } from '../src/browser/providers/files.ts';
import { createApiHandler } from '../src/http/api.ts';
import { createArtifactHandler } from '../src/http/handler.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import type { FileSource, FileSourceRegistry } from '../src/ports/index.ts';
import { PAGE_HTML, PEOPLE, TOKENS, flush, openAs } from './runtime-harness.ts';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const png = (bytes = PNG) => new Blob([bytes], { type: 'image/png' });

const DOCS = {
  'README.md': '# Project\n',
  'src/a.ts': 'export const a = 1;\n',
  'src/b.bin': Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
  'notes.txt': 'hello from the project, a line long enough to span a few small chunks\n',
  'run.sh': '#!/bin/sh\necho hi\n',
  '.env': 'SECRET=1\n',
};

interface EnvOptions {
  assets?: AssetsModuleOptions;
  /** Wire the file registry; default: one source named `docs` open to `interact` and up. */
  files?: FileSourceRegistry | null;
  assetStore?: boolean;
}

function makeEnv(options: EnvOptions = {}) {
  const adapter = createMemoryAdapter();
  const seen = collectingEvents();
  const records: { type: string }[] = [];
  const log = createEventService({ log: adapter.events, clock: { now: () => new Date() }, downstream: { publish: async (e) => { records.push(...e); await seen.publish(e); } } });
  const directory = createMemoryDirectory({ people: PEOPLE, tokens: TOKENS });
  const files = options.files === null ? undefined : options.files ?? createFileSourceRegistry({ docs: { source: createMemoryFileSource(DOCS), authorizer: levelAuthorizer('interact') } });
  const deps: Deps = {
    store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, state: adapter.state, events: log,
    caps: { grants: adapter.grants, docs: adapter.docs, directory, ...(options.assetStore === false ? {} : { assets: adapter.assets }), ...(files ? { files } : {}) },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events: log }),
  };
  const api = createApiHandler({ deps, auth: anonymousAuth('u_sean'), baseUrl: 'https://kit.test', capabilities: { modules: [createAssetsModule(options.assets), filesModule] } });
  const handler = createArtifactHandler({ deps, artifactsHost: '', frameAncestors: ['https://app.test'] });
  return { deps, adapter, api, seen, records, handler };
}
type Env = ReturnType<typeof makeEnv>;

const grant = (env: Env, id: string, who: string, level: 'view' | 'interact' | 'admin') =>
  env.adapter.grants.put({ artifactId: id, subject: { kind: 'principal', id: who }, level, createdAt: 't', createdBy: 'u_sean' });

async function publishWith(env: Env, capabilities: Record<string, unknown>) {
  const { meta } = await publishArtifact(env.deps, { title: 'Uploads', html: PAGE_HTML, owner: 'u_sean', capabilities });
  await grant(env, meta.id, 'u_admin', 'admin');
  await grant(env, meta.id, 'u_contrib', 'interact');
  await grant(env, meta.id, 'u_view', 'view');
  return meta.id;
}

function page(env: Env, id: string, token: string, extra: { confirm?: FilesProviderOptions['confirm']; save?: FilesProviderOptions['save']; calls?: string[]; sources?: Record<string, FileSource> } = {}) {
  return openAs(env, id, {
    token,
    wrap: (name, provider) => {
      const counted = { call: (op: string, args: Record<string, unknown>) => (extra.calls?.push(`${name}.${op}`), provider.call(op, args)) };
      if (name === 'assets') return createAssetsProvider(counted);
      if (name === 'files') return createFilesProvider(counted, { confirm: extra.confirm ?? (async () => true), save: extra.save ?? (() => {}), chunkBytes: 16 });
      return counted;
    },
  });
}

const rejects = async (promise: Promise<unknown>): Promise<{ code?: string; message?: string }> => {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string };
  }
  throw new Error('expected a rejection');
};

describe('assets', () => {
  it('is writer-only: admin and owner get a namespace, contributor and viewer get null', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {}, db: {} });
    const seen: Record<string, boolean> = {};
    for (const [who, token] of [['owner', 'tok_sean'], ['admin', 'tok_admin'], ['contributor', 'tok_contrib'], ['viewer', 'tok_view']] as const) {
      const p = await page(env, id, token);
      seen[who] = (await p.claude.use('assets')) !== null;
      p.close();
    }
    assert.deepEqual(seen, { owner: true, admin: true, contributor: false, viewer: false });
  });

  it('a page that did not declare assets gets null', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { db: {} });
    const p = await page(env, id, 'tok_sean');
    assert.equal(await p.claude.use('assets'), null);
    p.close();
  });

  it('upload, list, delete: the contract shapes', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {}, db: {} });
    const p = await page(env, id, 'tok_admin');
    const assets = await p.claude.use('assets');
    assert.equal(Object.isFrozen(assets), true);

    const up = await assets.upload(png());
    assert.match(up.id, /^[a-f0-9]{32}$/);
    assert.match(up.url, new RegExp(`^/_blob/${up.id}\\?b=`));
    assert.equal(up.sizeBytes, PNG.length);
    assert.equal(up.contentType, 'image/png');

    const listed = await assets.list();
    assert.equal(listed.assets.length, 1);
    assert.deepEqual(Object.keys(listed.assets[0]).sort(), ['contentType', 'createdAt', 'id', 'sizeBytes', 'url']);
    assert.match(listed.assets[0].createdAt, /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.deepEqual(listed.usage, { files: 1, bytes: PNG.length, maxFiles: 500, maxBytes: 256 * 1024 * 1024 });

    assert.deepEqual(await assets.delete(up.url), { deleted: true }, 'delete takes the url exactly as upload returned it');
    assert.deepEqual(await assets.delete(up.id), { deleted: false }, 'and is idempotent by id');
    assert.equal((await assets.list()).assets.length, 0);
    p.close();
  });

  it('options.type overrides blob.type; the type must be exact', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    const csv = await assets.upload(new Blob(['a,b\n1,2\n'], { type: 'application/vnd.ms-excel' }), { type: 'text/csv' });
    assert.equal(csv.contentType, 'text/csv');
    assert.equal((await rejects(assets.upload(new Blob(['a,b'], { type: 'text/csv;charset=utf-8' })))).code, 'unsupported_type');
    assert.equal((await rejects(assets.upload(new Blob(['<html>'], { type: 'text/html' })))).code, 'unsupported_type');
    assert.equal((await rejects(assets.upload(new Blob(['x'], { type: '' })))).code, 'invalid_request');
    assert.equal((await rejects(assets.upload('not a blob'))).code, 'invalid_request');
    assert.equal((await rejects(assets.upload(new Blob([], { type: 'image/png' })))).code, 'invalid_request');
    p.close();
  });

  it('text that is not UTF-8 is invalid_request; markup under a binary type is unsupported_type (server-checked)', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    assert.equal((await rejects(assets.upload(new Blob([Uint8Array.from([0x61, 0xe9, 0x2c])], { type: 'text/csv' })))).code, 'invalid_request');
    assert.equal((await rejects(assets.upload(new Blob(['<script>alert(1)</script>'], { type: 'image/png' })))).code, 'unsupported_type');
    assert.equal((await rejects(assets.upload(new Blob(['<html></html>'], { type: 'text/css' })))).code, 'unsupported_type');
    p.close();
  });

  it('over the cap is too_large, and a page-side refusal costs no round trip', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const calls: string[] = [];
    const p = await page(env, id, 'tok_sean', { calls });
    const assets = await p.claude.use('assets');
    const before = calls.length;
    assert.equal((await rejects(assets.upload(new Blob([new Uint8Array(20 * 1024 * 1024 + 1)], { type: 'image/png' })))).code, 'too_large');
    assert.equal((await rejects(assets.upload(new Blob([new Uint8Array(2 * 1024 * 1024 + 1)], { type: 'image/svg+xml' })))).code, 'too_large');
    assert.equal((await rejects(assets.upload(new Blob([new Uint8Array(16 * 1024 * 1024 + 1)], { type: 'text/css' })))).code, 'too_large');
    assert.equal(calls.length, before, 'nothing reached the provider');
    p.close();
  });

  it('a 20 MiB upload goes through whole', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    const big = new Uint8Array(20 * 1024 * 1024).fill(3);
    const up = await assets.upload(new Blob([big], { type: 'video/mp4' }));
    assert.equal(up.sizeBytes, big.length);
    assert.equal((await env.adapter.assets.get(id, up.id))?.bytes.length, big.length);
    p.close();
  });

  it('SVG is sanitised on upload and the stored size is the sanitised size', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    const dirty = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="1" height="1" onclick="x()"/></svg>';
    const up = await assets.upload(new Blob([dirty], { type: 'image/svg+xml' }));
    const stored = await env.adapter.assets.get(id, up.id);
    assert.equal(up.sizeBytes, stored?.bytes.length);
    assert.ok(up.sizeBytes < dirty.length);
    assert.doesNotMatch(new TextDecoder().decode(stored?.bytes), /script|onclick/);
    assert.equal((await rejects(assets.upload(new Blob(['<html/>'], { type: 'image/svg+xml' })))).code, 'unsupported_type');
    p.close();
  });

  it('enforces the per-artifact quota and says quota_or_state', async () => {
    const env = makeEnv({ assets: { maxFiles: 2, maxBytes: 40 } });
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    const a = await assets.upload(png());
    await assets.upload(png());
    assert.equal((await rejects(assets.upload(png()))).code, 'quota_or_state', 'a third file');
    await assets.delete(a.id);
    assert.equal((await rejects(assets.upload(png(new Uint8Array(30).fill(1))))).code, 'quota_or_state', 'bytes: 16 held + 30 > 40');
    assert.deepEqual((await assets.list()).usage, { files: 1, bytes: PNG.length, maxFiles: 2, maxBytes: 40 });
    p.close();
  });

  it('parallel uploads cannot overshoot the quota: the check and the put are serialised per artifact', async () => {
    const env = makeEnv({ assets: { maxFiles: 2 } });
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => assets.upload(png())));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
    assert.deepEqual([...new Set(results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.code))], ['quota_or_state']);
    assert.equal((await env.adapter.assets.usage(id)).files, 2);
    p.close();
  });

  it('a limiter turns a flood into rate_limited', async () => {
    let n = 0;
    const env = makeEnv({ assets: { limiter: { check: () => (++n > 2 ? { allowed: false, retryAfterSeconds: 7 } : { allowed: true, retryAfterSeconds: 0 }) } } });
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    await assets.upload(png());
    await assets.upload(png());
    assert.equal((await rejects(assets.upload(png()))).code, 'rate_limited');
    p.close();
  });

  it('the server refuses a reader even if a chrome were to forward the call (not_granted at the service)', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    for (const token of ['tok_contrib', 'tok_view']) {
      const response = await env.api(new Request(`https://kit.test/api/artifacts/${id}/cap/assets`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ op: 'list', args: {} }) }));
      assert.equal(response.status, 403, token);
    }
  });

  it('emits activity events that name the asset and never carry its bytes', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    const up = await assets.upload(png());
    await assets.delete(up.id);
    const events = await (await env.api(new Request(`https://kit.test/api/artifacts/${id}/events?after=0`, { headers: { authorization: 'Bearer tok_sean' } }))).json() as { events: { event: Record<string, unknown> }[] };
    const mine = events.events.map((e) => e.event).filter((e) => String(e.type).startsWith('artifact.asset.'));
    assert.deepEqual(mine.map((e) => e.type), ['artifact.asset.uploaded', 'artifact.asset.deleted']);
    assert.equal(mine[0]?.assetId, up.id);
    assert.equal(mine[0]?.bytes, PNG.length);
    assert.equal(mine[0]?.contentType, 'image/png');
    assert.doesNotMatch(JSON.stringify(mine), /iVBOR|data:|base64/);
    p.close();
  });

  it('assets.read hands a writer the bytes (kit extension), since a page cannot fetch', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const assets = await p.claude.use('assets');
    const up = await assets.upload(new Blob(['a,b\n1,2\n'], { type: 'text/csv' }));
    const got = await assets.read(up.id);
    assert.equal(new TextDecoder().decode(got.bytes), 'a,b\n1,2\n');
    assert.equal(got.contentType, 'text/csv');
    assert.equal((await rejects(assets.read('f'.repeat(32)))).code, 'upstream_error', 'a missing asset');
    p.close();
  });

  it('user.can("assets.write") is true for a writer of a declaring page only', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {}, user: {} });
    const plain = await publishWith(env, { user: {} });
    const out: Record<string, unknown> = {};
    for (const [label, aid, token] of [['admin', id, 'tok_admin'], ['contributor', id, 'tok_contrib'], ['admin-undeclared', plain, 'tok_admin']] as const) {
      const p = await page(env, aid, token);
      out[label] = await (await p.claude.use('user')).can('assets.write');
      p.close();
    }
    assert.deepEqual(out, { admin: true, contributor: false, 'admin-undeclared': false });
  });

  it('orphan pruning deletes old assets nothing references and spares referenced and fresh ones', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    let now = Date.parse('2026-01-01T00:00:00Z');
    const service = createAssetService({ ...env.deps, runtime: { ...env.deps.runtime, now: () => new Date(now) } } as Deps);
    const keep = await service.upload(id, 'u_sean', { type: 'image/png', bytes: PNG });
    const orphan = await service.upload(id, 'u_sean', { type: 'image/png', bytes: PNG });
    now += 2 * 60 * 60 * 1000;
    const fresh = await service.upload(id, 'u_sean', { type: 'image/png', bytes: PNG });
    const referenced = referencedAssetIds({ rows: [{ shot: keep.id }, { note: `see ${fresh.url.split('?')[0]}` }] });
    assert.ok(referenced.has(keep.id));
    const orphanFresh = await service.upload(id, 'u_sean', { type: 'image/png', bytes: PNG });
    const pruned = await service.prune(id, 'u_sean', { referenced });
    assert.deepEqual(pruned.deleted, [orphan.id], 'the old unreferenced one only; the fresh unreferenced one is inside the grace period');
    assert.ok(await env.adapter.assets.head(id, orphanFresh.id));
    assert.ok(await env.adapter.assets.head(id, keep.id));
  });

  it('deleting the artifact deletes its assets', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const p = await page(env, id, 'tok_sean');
    const up = await (await p.claude.use('assets')).upload(png());
    p.close();
    await deleteArtifact(env.deps, { id, by: 'u_sean' });
    assert.equal(await env.adapter.assets.head(id, up.id), null);
  });
});

describe('/_blob/<id>', () => {
  async function upload(env: Env, id: string, blob: Blob, token = 'tok_sean') {
    const p = await page(env, id, token);
    const up = await (await p.claude.use('assets')).upload(blob);
    p.close();
    return up as { id: string; url: string; sizeBytes: number; contentType: string };
  }
  const get = (env: Env, path: string, headers: Record<string, string> = {}, method = 'GET') => env.handler(new Request(`https://artifacts.test${path}`, { method, headers }));

  it('serves the bytes with the recorded type, nosniff, a locked-down CSP and cross-origin access for the page', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const up = await upload(env, id, png());
    const res = await get(env, up.url);
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('content-length'), String(PNG.length));
    assert.match(res.headers.get('cache-control') ?? '', /^private, max-age=\d+$/);
    assert.equal(res.headers.get('etag'), `"${up.id}"`);
  });

  it('revalidates with the etag, answers HEAD, and honours one byte range', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const up = await upload(env, id, png());
    assert.equal((await get(env, up.url, { 'if-none-match': `"${up.id}"` })).status, 304);
    const head = await get(env, up.url, {}, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(PNG.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const part = await get(env, up.url, { range: 'bytes=2-5' });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 2-5/${PNG.length}`);
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), PNG.slice(2, 6));
    assert.deepEqual(new Uint8Array(await (await get(env, up.url, { range: 'bytes=-3' })).arrayBuffer()), PNG.slice(-3));
    assert.equal((await get(env, up.url, { range: 'bytes=999-' })).status, 416);
  });

  it('is a bare 404 without a valid credential, and for every way of probing', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const other = await publishWith(env, { assets: {} });
    const up = await upload(env, id, png());
    const bare = `/_blob/${up.id}`;
    const token = new URL(`https://x${up.url}`).searchParams.get('b') as string;
    const seen = [
      await get(env, bare),
      await get(env, `${bare}?b=nonsense`),
      await get(env, `${bare}?b=${token}x`),
      await get(env, `${bare}?t=${token}`), // a blob token is not a view token
      await get(env, `/_blob/${'0'.repeat(32)}?b=${token}`), // no such asset
      await get(env, `/_blob/not-an-id?b=${token}`),
      await get(env, `${bare}/extra?b=${token}`),
      await get(env, `${bare}?b=${await createAssetService(env.deps).mintBlobToken(other)}`), // another artifact's token
    ];
    for (const r of seen) assert.equal(r.status, 404);
    // And the other direction: a blob token must not open the page itself.
    const pageWithBlobToken = await get(env, `/v/${id}?t=${token}`);
    assert.equal(pageWithBlobToken.status, 403, 'a blob token is not a view token');
    assert.equal(new Set(await Promise.all(seen.map((r) => r.text()))).size, 1, 'every failure reads the same');
  });

  it('accepts the page\'s own view token (?t=), and refuses an expired or foreign one', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const up = await upload(env, id, png());
    const exp = Math.floor(Date.now() / 1000);
    const live = await mintViewToken(env.deps, { id, exp: exp + 60 });
    assert.equal((await get(env, `/_blob/${up.id}?t=${live}`)).status, 200);
    assert.equal((await get(env, `/_blob/${up.id}?t=${await mintViewToken(env.deps, { id, exp: exp - 10 })}`)).status, 404);
    const other = await publishWith(env, { assets: {} });
    assert.equal((await get(env, `/_blob/${up.id}?t=${await mintViewToken(env.deps, { id: other, exp: exp + 60 })}`)).status, 404, "another artifact's token never opens this artifact's asset");
  });

  it('an expired blob token stops working; a deleted asset is gone at once', async () => {
    const env = makeEnv({ assets: { blobTokenTtlSeconds: -5 } });
    const id = await publishWith(env, { assets: {} });
    const up = await upload(env, id, png());
    assert.equal((await get(env, up.url)).status, 404, 'expired');
    const env2 = makeEnv();
    const id2 = await publishWith(env2, { assets: {} });
    const up2 = await upload(env2, id2, png());
    assert.equal((await get(env2, up2.url)).status, 200);
    await env2.adapter.assets.delete(id2, up2.id);
    assert.equal((await get(env2, up2.url)).status, 404);
  });

  it('stops serving once the artifact no longer declares assets', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {}, db: {} });
    const up = await upload(env, id, png());
    assert.equal((await get(env, up.url)).status, 200);
    await updateArtifact(env.deps, { id, by: 'u_sean', expectedVersion: 1, capabilities: { db: {} } });
    assert.equal((await get(env, up.url)).status, 404);
  });

  it('SVG can be an image but never a document: navigation and framing are refused', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const up = await upload(env, id, new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], { type: 'image/svg+xml' }));
    assert.equal((await get(env, up.url, { 'sec-fetch-dest': 'image' })).status, 200);
    assert.equal((await get(env, up.url)).status, 200, 'a non-browser client sends no fetch metadata');
    for (const dest of ['document', 'iframe', 'frame', 'embed', 'object']) assert.equal((await get(env, up.url, { 'sec-fetch-dest': dest })).status, 404, dest);
    assert.equal((await get(env, up.url, { 'sec-fetch-mode': 'navigate' })).status, 404);
    const ok = await get(env, up.url, { 'sec-fetch-dest': 'image' });
    assert.equal(ok.headers.get('content-type'), 'image/svg+xml');
    assert.match(ok.headers.get('content-security-policy') ?? '', /default-src 'none'; sandbox/);
  });

  it('text assets are served under their declared type, as attachments, never as a page', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const md = await upload(env, id, new Blob(['<script>alert(1)</script>\n# hi'], { type: 'text/markdown' }));
    const res = await get(env, md.url);
    assert.equal(res.headers.get('content-type'), 'text/markdown');
    assert.equal(res.headers.get('content-disposition'), 'attachment');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  it('only GET and HEAD, and only where an asset store is wired', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {} });
    const up = await upload(env, id, png());
    assert.equal((await get(env, up.url, {}, 'POST')).status, 405);
    const bare = makeEnv({ assetStore: false });
    assert.equal((await get(bare, `/_blob/${up.id}`)).status, 404);
  });

  it('the page itself is served with a CSP that lets it load its own assets and still has connect-src none', async () => {
    const env = makeEnv();
    const id = await publishWith(env, { assets: {}, db: {} });
    const plain = await publishWith(env, { db: {} });
    const mint = (aid: string) => mintViewToken(env.deps, { id: aid, exp: Math.floor(Date.now() / 1000) + 60 });
    const csp = async (aid: string) => (await get(env, `/v/${aid}?t=${await mint(aid)}`)).headers.get('content-security-policy') ?? '';
    const withAssets = await csp(id);
    assert.match(withAssets, /img-src data: blob: 'self'/);
    assert.match(withAssets, /font-src data:[^;]*'self'/);
    assert.match(withAssets, /connect-src 'none'/);
    assert.doesNotMatch(await csp(plain), /'self'/);
  });
});

describe('a declaring page is never public', () => {
  it('refuses to share-link an artifact that declares assets or files', async () => {
    const env = makeEnv();
    for (const capabilities of [{ assets: {} }, { files: { source: 'docs' } }, { db: {}, assets: {} }]) {
      const id = await publishWith(env, capabilities);
      await assert.rejects(shareArtifact(env.deps, { id, by: 'u_sean' }), (e: { code?: string; message?: string }) => e.code === 'forbidden' && /public share link is refused/.test(e.message ?? ''));
      assert.equal((await env.deps.store.get(id as never))?.shareToken, null);
    }
  });

  it('refuses to declare them on an artifact that already has a share link, and allows it after unsharing', async () => {
    const env = makeEnv();
    const { meta } = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { db: {} } });
    await shareArtifact(env.deps, { id: meta.id, by: 'u_sean' });
    await assert.rejects(updateArtifact(env.deps, { id: meta.id, by: 'u_sean', expectedVersion: 1, capabilities: { db: {}, assets: {} } }), (e: { code?: string; message?: string }) => e.code === 'forbidden' && /Unshare it first/.test(e.message ?? ''));
    await unshareArtifact(env.deps, { id: meta.id, by: 'u_sean' });
    const updated = await updateArtifact(env.deps, { id: meta.id, by: 'u_sean', expectedVersion: 1, capabilities: { db: {}, assets: {} } });
    assert.deepEqual(Object.keys(updated.capabilities ?? {}), ['db', 'assets']);
  });

  it('db alone is still shareable (it has always degraded to null for a link visitor)', async () => {
    const env = makeEnv();
    const { meta } = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { db: {} } });
    await assert.doesNotReject(shareArtifact(env.deps, { id: meta.id, by: 'u_sean' }));
  });
});

describe('publish-time gates', () => {
  it('declaring assets without an asset store is refused as unsupported', async () => {
    const env = makeEnv({ assetStore: false });
    await assert.rejects(publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { assets: {} } }), (e: { code?: string }) => e.code === 'unsupported');
  });

  it('assets takes no options', async () => {
    const env = makeEnv();
    await assert.rejects(publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { assets: { maxBytes: 1 } } }), /takes no options/);
  });

  it('declaring files without a registry, with an unknown source, or with a bad name is refused in words that name the fix', async () => {
    const none = makeEnv({ files: null });
    await assert.rejects(publishArtifact(none.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { files: { source: 'docs' } } }), (e: { code?: string }) => e.code === 'unsupported');
    const env = makeEnv();
    await assert.rejects(publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { files: { source: 'nope' } } }), /not registered on this host\. Registered: docs/);
    for (const bad of [{}, { source: '' }, { source: '../x' }, { source: 5 }, { source: 'a/b' }, { source: 'x', extra: 1 }, { source: 'a', project: 'b' }]) {
      await assert.rejects(publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { files: bad } }), /capabilities\.files/, JSON.stringify(bad));
    }
  });

  it('the publisher must hold access to the source they declare', async () => {
    const registry = createFileSourceRegistry({ private: { source: createMemoryFileSource(DOCS), authorizer: principalAuthorizer(['u_admin']) } });
    const env = makeEnv({ files: registry });
    await assert.rejects(publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { files: { source: 'private' } } }), (e: { code?: string; message?: string }) => e.code === 'forbidden' && /do not have access to file source "private"/.test(e.message ?? ''));
    const ok = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_admin', capabilities: { files: { source: 'private' } } });
    assert.deepEqual(ok.meta.capabilities, { files: { source: 'private' } });
    // The same gate guards a later update that adds the declaration.
    const { meta } = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean' });
    await assert.rejects(updateArtifact(env.deps, { id: meta.id, by: 'u_sean', expectedVersion: 1, capabilities: { files: { source: 'private' } } }), (e: { code?: string }) => e.code === 'forbidden');
  });

  it('a throwing authorizer fails closed at publish', async () => {
    const registry = createFileSourceRegistry({ boom: { source: createMemoryFileSource(DOCS), authorizer: { canRead: async () => { throw new Error('directory down'); } } } });
    const env = makeEnv({ files: registry });
    await assert.rejects(publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { files: { source: 'boom' } } }), (e: { code?: string }) => e.code === 'forbidden');
  });

  it('`project` is accepted as Claude\'s spelling of `source` and stored as `source`', async () => {
    const env = makeEnv();
    const { meta } = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { files: { project: 'docs' } } });
    assert.deepEqual(meta.capabilities, { files: { source: 'docs' } });
  });
});

describe('files', () => {
  async function declared(env: Env = makeEnv()) {
    const id = await publishWith(env, { files: { source: 'docs' }, db: {} });
    return { env, id };
  }
  const text = (b: Uint8Array) => new TextDecoder().decode(b);

  it('a viewer who may read the source lists, reads and pages; the contract shapes hold', async () => {
    const { env, id } = await declared();
    const p = await page(env, id, 'tok_contrib');
    const files = await p.claude.use('files');
    assert.equal(Object.isFrozen(files), true);
    const top = await files.list();
    assert.deepEqual(top.entries.map((e: { path: string }) => e.path), ['README.md', 'notes.txt', 'run.sh', 'src']);
    assert.equal(top.cursor, undefined);
    assert.deepEqual(Object.keys(top.entries[0]).sort(), ['isDirectory', 'path', 'size']);
    assert.deepEqual((await files.list({ path: 'src' })).entries.map((e: { path: string }) => e.path), ['src/a.ts', 'src/b.bin']);
    assert.equal((await files.list({ recursive: true })).entries.length, 6);

    const read = await files.read('README.md');
    assert.equal(read.bytes instanceof Uint8Array, true);
    assert.equal(text(read.bytes), '# Project\n');
    assert.equal(read.size, 10);
    assert.equal(typeof read.revision, 'string');
    assert.equal(text((await files.read('README.md', { offset: 2, length: 4 })).bytes), 'Proj');
    assert.deepEqual((await files.read('src/b.bin')).bytes, DOCS['src/b.bin']);
    assert.equal((await files.read('README.md', { offset: 10 })).bytes.length, 0);
    p.close();
  });

  it('a viewer who may NOT read the source resolves a namespace but every call is not_found, with no prompt', async () => {
    const { env, id } = await declared();
    let prompted = 0;
    const p = await page(env, id, 'tok_view', { confirm: async () => (prompted++, true) });
    const files = await p.claude.use('files');
    assert.ok(files, 'the namespace resolves: the contract hides the files, not the capability');
    for (const call of [() => files.list(), () => files.read('README.md'), () => files.download('README.md'), () => files.list({ path: 'src' })]) {
      assert.equal((await rejects(call())).code, 'not_found');
    }
    assert.equal(prompted, 0, 'never asked');
    p.close();
  });

  it('"no such file", "secret" and "not allowed" are the same answer', async () => {
    const { env, id } = await declared();
    const allowed = await page(env, id, 'tok_contrib');
    const denied = await page(env, id, 'tok_view');
    const a = await rejects((await allowed.claude.use('files')).read('missing.txt'));
    const b = await rejects((await allowed.claude.use('files')).read('.env'));
    const c = await rejects((await denied.claude.use('files')).read('README.md'));
    assert.deepEqual([a.code, b.code, c.code], ['not_found', 'not_found', 'not_found']);
    assert.equal(a.message, b.message);
    assert.equal(b.message, c.message);
    allowed.close();
    denied.close();
  });

  it('bad requests are bad_request: traversal, folders, windows', async () => {
    const { env, id } = await declared();
    const p = await page(env, id, 'tok_contrib');
    const files = await p.claude.use('files');
    for (const path of ['../etc/passwd', '/etc/passwd', 'src//a.ts', 'a\\b', 'x\u0000y']) assert.equal((await rejects(files.read(path))).code, 'bad_request', path);
    assert.equal((await rejects(files.read('src'))).code, 'bad_request');
    assert.equal((await rejects(files.read('README.md', { offset: 99 }))).code, 'bad_request');
    assert.equal((await rejects(files.list({ path: 'README.md' }))).code, 'bad_request');
    assert.equal((await rejects(files.list({ cursor: 'junk' }))).code, 'bad_request');
    assert.equal((await rejects(files.download(''))).code, 'bad_request');
    p.close();
  });

  it('the page cannot reach any other source: it never names one', async () => {
    const registry = createFileSourceRegistry({
      docs: { source: createMemoryFileSource(DOCS), authorizer: levelAuthorizer('view') },
      secret: { source: createMemoryFileSource({ 'payroll.csv': 'x' }), authorizer: levelAuthorizer('view') },
    });
    const env = makeEnv({ files: registry });
    const id = await publishWith(env, { files: { source: 'docs' } });
    const direct = await env.api(new Request(`https://kit.test/api/artifacts/${id}/cap/files`, { method: 'POST', headers: { authorization: 'Bearer tok_contrib', 'content-type': 'application/json' }, body: JSON.stringify({ op: 'read', args: { path: 'payroll.csv', source: 'secret' } }) }));
    assert.equal(direct.status, 404, 'an extra `source` argument is ignored: the declared source has no payroll.csv');
  });

  it('download: the viewer confirms the name and size, the file is read in ranges, and the page never gets the bytes', async () => {
    const { env, id } = await declared();
    const offers: { filename: string; bytes: number }[] = [];
    const saved: { filename: string; data: Blob }[] = [];
    const calls: string[] = [];
    const p = await page(env, id, 'tok_contrib', { calls, confirm: async (o) => (offers.push(o), true), save: (f) => void saved.push(f) });
    const files = await p.claude.use('files');
    const result = await files.download('notes.txt');
    assert.deepEqual(result, { status: 'saved' }, 'nothing but a status');
    assert.deepEqual(offers, [{ filename: 'notes.txt', bytes: (DOCS['notes.txt'] as string).length }]);
    assert.equal(saved.length, 1);
    assert.equal(await saved[0]?.data.text(), DOCS['notes.txt']);
    assert.ok(calls.filter((c) => c === 'files.read').length >= 4, 'the 16-byte chunks made several range reads');
    p.close();
  });

  it('download: declining is `declined` and nothing is read or saved', async () => {
    const { env, id } = await declared();
    const calls: string[] = [];
    let saved = 0;
    const p = await page(env, id, 'tok_contrib', { calls, confirm: async () => false, save: () => void saved++ });
    const files = await p.claude.use('files');
    assert.equal((await rejects(files.download('notes.txt'))).code, 'declined');
    assert.equal(saved, 0);
    assert.equal(calls.filter((c) => c === 'files.read').length, 0);
    p.close();
  });

  it('download: programs and secrets never reach the confirmation dialog', async () => {
    const { env, id } = await declared();
    let asked = 0;
    const p = await page(env, id, 'tok_contrib', { confirm: async () => (asked++, true) });
    const files = await p.claude.use('files');
    assert.equal((await rejects(files.download('run.sh'))).code, 'bad_request');
    assert.equal((await rejects(files.download('.env'))).code, 'not_found');
    assert.equal((await rejects(files.download('src'))).code, 'bad_request');
    assert.equal(asked, 0);
    p.close();
  });

  it('download: a file that changes while it is being saved is `changed`, and nothing is saved', async () => {
    let revision = 0;
    const inner = createMemoryFileSource(DOCS);
    const flaky: FileSource = { ...inner, read: async (path, o) => { const r = await inner.read(path, o); return { ...r, revision: `${r.revision}-${revision++ >= 1 ? 'b' : 'a'}` }; }, download: async (path) => ({ ...(await inner.download(path)), revision: (await inner.read(path)).revision + '-a' }) };
    const registry = createFileSourceRegistry({ docs: { source: flaky, authorizer: levelAuthorizer('interact') } });
    const { env, id } = await declared(makeEnv({ files: registry }));
    let saved = 0;
    const p = await page(env, id, 'tok_contrib', { save: () => void saved++ });
    assert.equal((await rejects((await p.claude.use('files')).download('notes.txt'))).code, 'changed');
    assert.equal(saved, 0);
    p.close();
  });

  it('a second download while a prompt is open is rate_limited', async () => {
    const { env, id } = await declared();
    let release!: (v: boolean) => void;
    const p = await page(env, id, 'tok_contrib', { confirm: () => new Promise<boolean>((r) => (release = r)) });
    const files = await p.claude.use('files');
    const first = files.download('notes.txt');
    await flush(20);
    assert.equal((await rejects(files.download('README.md'))).code, 'rate_limited');
    release(true);
    assert.deepEqual(await first, { status: 'saved' });
    p.close();
  });

  it('asSampleTools returns the two sample tools over the same source', async () => {
    const { env, id } = await declared();
    const p = await page(env, id, 'tok_contrib');
    const files = await p.claude.use('files');
    const tools = await files.asSampleTools();
    assert.deepEqual(tools.map((t: { name: string }) => t.name), ['list_project_files', 'read_project_file']);
    for (const t of tools) {
      assert.equal(typeof t.description, 'string');
      assert.equal(t.inputSchema.type, 'object');
      assert.equal(typeof t.execute, 'function');
    }
    const ctx = { signal: new AbortController().signal };
    const listed = await tools[0].execute({ path: 'src' }, ctx);
    assert.deepEqual(listed.entries.map((e: { path: string }) => e.path), ['src/a.ts', 'src/b.bin']);
    const read = await tools[1].execute({ path: 'README.md' }, ctx);
    assert.deepEqual(read, { path: 'README.md', size: 10, offset: 0, text: '# Project\n', truncated: false });
    assert.match((await tools[1].execute({ path: 'src/b.bin' }, ctx)).error, /binary/);
    assert.equal((await rejects(tools[1].execute({ path: '.env' }, ctx))).code, 'not_found');
    await assert.rejects(tools[0].execute({}, { signal: AbortSignal.abort() }));
    p.close();
  });

  it('read_project_file windows long files at about 12 KB and says where to continue', async () => {
    const long = 'x'.repeat(30_000);
    const registry = createFileSourceRegistry({ docs: { source: createMemoryFileSource({ 'long.txt': long }), authorizer: levelAuthorizer('interact') } });
    const { env, id } = await declared(makeEnv({ files: registry }));
    const p = await page(env, id, 'tok_contrib');
    const [, read] = await (await p.claude.use('files')).asSampleTools();
    const first = await read.execute({ path: 'long.txt' }, { signal: new AbortController().signal });
    assert.equal(first.text.length, 12288);
    assert.equal(first.truncated, true);
    assert.equal(first.nextOffset, 12288);
    const last = await read.execute({ path: 'long.txt', offset: 24576 }, { signal: new AbortController().signal });
    assert.equal(last.text.length, 30_000 - 24576);
    assert.equal(last.truncated, false);
    p.close();
  });

  it('files.write is false: there is nothing to write through a read-only source', async () => {
    const { env, id } = await declared();
    const withUser = await publishWith(env, { files: { source: 'docs' }, user: {} });
    const p = await page(env, withUser, 'tok_admin');
    assert.equal(await (await p.claude.use('user')).can('files.write'), false);
    p.close();
    void id;
  });
});
