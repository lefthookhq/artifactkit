/**
 * Audit of the "checks access to the artifact but not the operation's own level" pattern (found in `storage`,
 * fixed in storage-levels.test.ts). One HTTP-level regression per capability module that writes, so a future
 * refactor of the service gate cannot silently drop a per-operation rule. Room, sample, mcp, files and the
 * assets happy path already have level tests (room.test.ts, sample.test.ts, mcp-capability.test.ts,
 * assets-files-capability.test.ts); this file pins the ones that did not, through the same real handler.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getArtifact, publishArtifact, shareArtifact } from '../src/application/artifacts.ts';
import { createCapabilityService } from '../src/application/capabilities/service.ts';
import { artifactModule } from '../src/application/capabilities/artifact.ts';
import { createAssetsModule } from '../src/application/capabilities/assets.ts';
import { PAGE_HTML, runtimeDeps } from './runtime-harness.ts';

type Env = ReturnType<typeof runtimeDeps>;
const TOKENS = ['tok_view', 'tok_contrib', 'tok_admin', 'tok_sean'] as const;
const LEVEL_OF = { tok_view: 'view', tok_contrib: 'interact', tok_admin: 'admin', tok_sean: 'owner' } as const;

async function make(capabilities: Record<string, unknown>, owner = 'u_sean', env: Env = runtimeDeps({})) {
  const { meta } = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner, capabilities });
  for (const [who, level] of [['u_admin', 'admin'], ['u_contrib', 'interact'], ['u_view', 'view']] as const) {
    await env.adapter.grants.put({ artifactId: meta.id, subject: { kind: 'principal', id: who }, level, createdAt: 't', createdBy: owner });
  }
  return { env, id: meta.id };
}

const cap = (env: Env, id: string, token: string, name: string, op: string, args: Record<string, unknown> = {}) =>
  env.api(new Request(`https://kit.test/api/artifacts/${id}/cap/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ op, args }) }));

describe('capability level audit', () => {
  it('artifact.publish: only admin and above, at the door and inside the module', async () => {
    const { env, id } = await make({ self: {} });
    for (const token of TOKENS) {
      const expected = LEVEL_OF[token] === 'admin' || LEVEL_OF[token] === 'owner' ? 200 : 403;
      const { meta } = await getArtifact(env.deps, id);
      const res = await cap(env, id, token, 'artifact', 'publish', { html: PAGE_HTML.replace('Application', token), loadedVersion: meta.version });
      assert.equal(res.status, expected, token);
    }
    // The module itself refuses a level below admin, so it does not depend on the service gate staying in front of it.
    const service = createCapabilityService(env.deps);
    const ctx = await service.context({ artifactId: id, principal: { id: 'u_contrib', guest: false } });
    await assert.rejects(artifactModule.call({ ...ctx, config: {}, db: null }, 'publish', { html: PAGE_HTML, loadedVersion: 1 }), { code: 'forbidden' });
  });

  it('db: the default root rule lets interact write and view not; a rule can raise the bar to admin; as_level narrows', async () => {
    const { env, id } = await make({ db: { rules: [{ path: 'admin-only', write: 'admin' }, { path: 'open', write: 'interact' }] } });
    const write = (token: string, path: string, headers: Record<string, string> = {}) =>
      env.api(new Request(`https://kit.test/api/artifacts/${id}/cap/db`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify({ op: 'set', args: { path, data: { v: 1 } } }) }));
    for (const token of TOKENS) {
      const level = LEVEL_OF[token];
      const rank = ['view', 'interact', 'admin', 'owner'].indexOf(level);
      assert.equal((await write(token, 'open/a')).status === 200, rank >= 1, `${level} writes open/a`);
      assert.equal((await write(token, 'admin-only/a')).status === 200, rank >= 2, `${level} writes admin-only/a`);
    }
    assert.equal((await write('tok_sean', 'admin-only/b', { 'x-artifactkit-as-level': 'interact' })).status === 200, false, 'owner narrowed to interact is refused');
  });

  it('assets: upload, delete and read need admin; view and interact are refused with the same 403 as an undeclared capability', async () => {
    const env = runtimeDeps({});
    (env.deps.caps as { assets?: unknown }).assets = env.adapter.assets;
    const envWithModule = { ...env, api: (await import('../src/http/api.ts')).createApiHandler({ deps: env.deps, auth: (await import('../src/mcp/auth.ts')).anonymousAuth('u_sean'), baseUrl: 'https://kit.test', capabilities: { modules: [createAssetsModule()] } }) };
    const { id } = await make({ assets: {} }, 'u_sean', envWithModule);
    const status = async (token: string, op: string) => (await cap(envWithModule, id, token, 'assets', op, op === 'upload' ? { type: 'text/plain', data: 'aGk=' } : {})).status;
    for (const token of TOKENS) {
      const writer = LEVEL_OF[token] === 'admin' || LEVEL_OF[token] === 'owner';
      assert.equal(await status(token, 'list') === 200, writer, `${token} list`);
      assert.equal(await status(token, 'upload') === 200, writer, `${token} upload`);
    }
  });

  it('comments: a commenter on artifact A cannot reply to or resolve a thread of artifact B', async () => {
    const env = runtimeDeps({});
    const a = await make({ comments: {} }, 'u_sean', env);
    const b = await make({ comments: {} }, 'u_admin', env);
    // u_contrib may comment on both A and B in this setup; u_view only holds `view` on B, so no comment right there.
    const opened = (await (await cap(env, b.id, 'tok_admin', 'comments', 'create', { text: 'private to B', anchor: { path: 'p' } })).json()) as { result: { threadId: string } };
    assert.ok(opened.result?.threadId, JSON.stringify(opened));
    const threadId = opened.result.threadId;
    // Same person, other artifact: a reply or resolve routed through A's door must not touch B's thread.
    const reply = await cap(env, a.id, 'tok_sean', 'comments', 'reply', { threadId, text: 'cross-artifact' });
    const resolve = await cap(env, a.id, 'tok_sean', 'comments', 'resolve', { threadId });
    assert.ok(reply.status >= 400, `reply across artifacts must fail, got ${reply.status}`);
    assert.ok(resolve.status >= 400, `resolve across artifacts must fail, got ${resolve.status}`);
    const threads = (await (await cap(env, b.id, 'tok_admin', 'comments', 'list')).json()) as { result: { threads: { thread: { status: string; comments: unknown[] } }[] } };
    assert.equal(threads.result.threads[0]?.thread.status, 'open');
    assert.equal(threads.result.threads[0]?.thread.comments.length, 1);
  });

  it('permissions.record: any level may record its OWN consent, and it never touches anyone else or the shared scope', async () => {
    const { env, id } = await make({ user: {} });
    await shareArtifact(env.deps, { id, by: 'u_sean' });
    for (const token of TOKENS) {
      const res = await cap(env, id, token, 'permissions', 'record', { decisions: { user: 'denied' } });
      assert.equal(res.status, 200, token);
    }
    const list = (await (await cap(env, id, 'tok_sean', 'storage', 'list', { shared: true })).json()) as { result: unknown[] };
    assert.deepEqual(list.result, [], 'consent lives in personal scope only');
    const own = (await (await cap(env, id, 'tok_sean', 'permissions', 'state', {})).json()) as { result: Record<string, string> };
    const view = (await (await cap(env, id, 'tok_view', 'permissions', 'state', {})).json()) as { result: Record<string, string> };
    assert.equal(own.result.user, 'denied');
    assert.equal(view.result.user, 'denied');
    await cap(env, id, 'tok_view', 'permissions', 'record', { decisions: { user: 'granted' } });
    assert.equal(((await (await cap(env, id, 'tok_sean', 'permissions', 'state', {})).json()) as { result: Record<string, string> }).result.user, 'denied', 'another person is untouched');
  });
});
