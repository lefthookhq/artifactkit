/**
 * `storage` is built in, so the capability service does not gate it by a declared minimum level. The
 * module therefore owns the per-operation rule, and this file pins it (Codex finding P1 on the
 * seanspeaks.me runtime PR).
 *
 * The rule, from ADR 0006 and `docs/collaboration.md`: personal state is for any principal who can use
 * storage; writing or deleting SHARED state needs the `admin` level (the editor role) or above. A
 * contributor (`interact`) may write where a page's `db` rules allow, which is a different surface; it is
 * not an editor. Reading and listing shared state stays open to any level that can reach the artifact.
 *
 * Everything goes through the real HTTP handler and the real capability service over the memory adapter.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { publishArtifact, shareArtifact } from '../src/application/artifacts.ts';
import { createCapabilityService } from '../src/application/capabilities/service.ts';
import { createCapabilityHost } from '../src/browser/host.ts';
import { createHttpProvider } from '../src/browser/providers/index.ts';
import { installStorageBridge } from '../src/browser/bridge.ts';
import { PAGE_HTML, frames, runtimeDeps } from './runtime-harness.ts';

type Env = ReturnType<typeof runtimeDeps>;

async function make(declared: Record<string, unknown> = { user: {} }) {
  const env = runtimeDeps();
  const { meta } = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: declared });
  for (const [who, level] of [['u_admin', 'admin'], ['u_contrib', 'interact'], ['u_view', 'view']] as const) {
    await env.adapter.grants.put({ artifactId: meta.id, subject: { kind: 'principal', id: who }, level, createdAt: 't', createdBy: 'u_sean' });
  }
  const { token } = await shareArtifact(env.deps, { id: meta.id, by: 'u_sean' });
  return { env, id: meta.id, shareToken: token };
}

const storage = (env: Env, id: string, token: string, body: unknown, headers: Record<string, string> = {}, path = `/api/artifacts/${id}/cap/storage`) =>
  env.api(new Request(`https://kit.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) }));

const WHO = [
  ['tok_view', 'view', false],
  ['tok_contrib', 'interact', false],
  ['tok_admin', 'admin', true],
  ['tok_sean', 'owner', true],
] as const;

describe('shared storage writes need the editor level (admin) or above', () => {
  it('REPRODUCTION: a view-level principal cannot overwrite or delete a shared key', async () => {
    const { env, id } = await make();
    assert.equal((await storage(env, id, 'tok_sean', { op: 'set', args: { key: 'board', value: 'owner', shared: true } })).status, 200);
    const overwrite = await storage(env, id, 'tok_view', { op: 'set', args: { key: 'board', value: 'pwned', shared: true } });
    assert.equal(overwrite.status, 403);
    const del = await storage(env, id, 'tok_view', { op: 'delete', args: { key: 'board', shared: true } });
    assert.equal(del.status, 403);
    const read = (await (await storage(env, id, 'tok_sean', { op: 'get', args: { key: 'board', shared: true } })).json()) as { result: { value: string } };
    assert.equal(read.result.value, 'owner');
  });

  for (const [token, level, mayWrite] of WHO) {
    it(`matrix at ${level}: shared set/delete ${mayWrite ? 'allowed' : 'refused'}, shared get/list and personal set/get/delete/list always allowed`, async () => {
      const { env, id } = await make();
      await storage(env, id, 'tok_sean', { op: 'set', args: { key: 'seed', value: 's', shared: true } });
      const status = async (op: string, args: Record<string, unknown>) => (await storage(env, id, token, { op, args })).status;
      assert.equal(await status('set', { key: 'k', value: 'v', shared: true }), mayWrite ? 200 : 403, 'shared set');
      assert.equal(await status('set', { key: 'seed', value: 'v2', shared: true, expectRev: 1 }), mayWrite ? 200 : 403, 'shared set with CAS');
      assert.equal(await status('delete', { key: 'seed', shared: true }), mayWrite ? 200 : 403, 'shared delete');
      assert.equal(await status('get', { key: 'k', shared: true }), 200, 'shared get');
      assert.equal(await status('list', { shared: true }), 200, 'shared list');
      assert.equal(await status('set', { key: 'mine', value: 'v' }), 200, 'personal set');
      assert.equal(await status('get', { key: 'mine' }), 200, 'personal get');
      assert.equal(await status('list', {}), 200, 'personal list');
      assert.equal(await status('delete', { key: 'mine' }), 200, 'personal delete');
    });
  }

  it('a refused shared write changes nothing: value, rev and key set are exactly as before', async () => {
    const { env, id } = await make();
    await storage(env, id, 'tok_sean', { op: 'set', args: { key: 'a', value: '1', shared: true } });
    for (const token of ['tok_view', 'tok_contrib']) {
      await storage(env, id, token, { op: 'set', args: { key: 'a', value: 'x', shared: true } });
      await storage(env, id, token, { op: 'set', args: { key: 'b', value: 'x', shared: true } });
      await storage(env, id, token, { op: 'delete', args: { key: 'a', shared: true } });
    }
    const list = (await (await storage(env, id, 'tok_sean', { op: 'list', args: { shared: true } })).json()) as { result: { key: string; rev: number }[] };
    assert.deepEqual(list.result.map((k) => [k.key, k.rev]), [['a', 1]]);
  });

  it('as_level narrows: an owner or editor asking to be treated as interact/view cannot write shared state; asking for more changes nothing', async () => {
    const { env, id } = await make();
    for (const token of ['tok_sean', 'tok_admin']) {
      for (const as of ['view', 'interact']) {
        const h = { 'x-artifactkit-as-level': as };
        assert.equal((await storage(env, id, token, { op: 'set', args: { key: 'n', value: 'v', shared: true } }, h)).status, 403, `${token} as ${as} set`);
        assert.equal((await storage(env, id, token, { op: 'delete', args: { key: 'n', shared: true } }, h)).status, 403, `${token} as ${as} delete`);
        assert.equal((await storage(env, id, token, { op: 'set', args: { key: 'p', value: 'v' } }, h)).status, 200, `${token} as ${as} personal`);
      }
    }
    assert.equal((await storage(env, id, 'tok_admin', { op: 'set', args: { key: 'n', value: 'v', shared: true } }, { 'x-artifactkit-as-level': 'owner' })).status, 200, 'cannot raise, but admin stays admin');
    assert.equal((await storage(env, id, 'tok_view', { op: 'set', args: { key: 'n', value: 'v', shared: true } }, { 'x-artifactkit-as-level': 'admin' })).status, 403, 'cannot raise a viewer');
    assert.equal((await storage(env, id, 'tok_sean', { op: 'set', args: { key: 'q', value: 'v', shared: true } }, {}, `/api/artifacts/${id}/cap/storage?as_level=view`)).status, 403, 'query form of as_level narrows too');
  });

  it('a share-link visitor with a view-level identity is refused the same way (link + principal)', async () => {
    const { env, id, shareToken } = await make();
    const res = await storage(env, id, 'tok_view', { op: 'set', args: { key: 'k', value: 'v', shared: true } }, { 'x-artifactkit-share': shareToken });
    assert.equal(res.status, 403);
    assert.equal((await storage(env, id, 'tok_view', { op: 'set', args: { key: 'k', value: 'v' } }, { 'x-artifactkit-share': shareToken })).status, 200, 'personal is fine');
  });

  it('truthiness games do not reach the shared scope or its rule: only the boolean true means shared, and it is the strict one that is gated', async () => {
    const { env, id } = await make();
    for (const shared of ['true', 1, 'yes']) {
      await storage(env, id, 'tok_view', { op: 'set', args: { key: 'g', value: 'v', shared } });
    }
    const list = (await (await storage(env, id, 'tok_sean', { op: 'list', args: { shared: true } })).json()) as { result: unknown[] };
    assert.deepEqual(list.result, [], 'nothing landed in shared');
  });

  it('the legacy artifactkit.storage channel through the host reaches the same rule', async () => {
    const { env, id } = await make();
    for (const [token, level, mayWrite] of WHO) {
      const http = { artifactId: id, fetch: (async (url: string, init: RequestInit) => env.api(new Request(`https://kit.test${url}`, init))) as unknown as typeof fetch, headers: () => ({ authorization: `Bearer ${token}` }) };
      let host!: ReturnType<typeof createCapabilityHost>;
      const w = frames(() => host);
      host = createCapabilityHost({ frame: () => w.frameProxy, providers: { storage: createHttpProvider('storage', http) }, manifest: () => [{ name: 'storage' }] });
      const bridge = installStorageBridge({ view: w.view, timeoutMs: 500 });
      const attempt = bridge.storage.set(`legacy-${level}`, 'v', { shared: true });
      if (mayWrite) await attempt;
      else await assert.rejects(attempt, (e: { code?: string }) => e.code === 'forbidden', `${level} must be refused through the legacy channel`);
      await bridge.storage.set(`mine-${level}`, 'v');
      bridge.dispose();
    }
    const list = (await (await storage(env, id, 'tok_sean', { op: 'list', args: { shared: true } })).json()) as { result: { key: string }[] };
    assert.deepEqual(list.result.map((k) => k.key).sort(), ['legacy-admin', 'legacy-owner']);
  });

  it('service level: the rule lives in the module, not the HTTP route (call the capability service directly)', async () => {
    const { env, id } = await make();
    const service = createCapabilityService(env.deps);
    const principal = { id: 'u_view', guest: false };
    const ctx = await service.context({ artifactId: id, principal });
    assert.equal(ctx.level, 'view');
    await assert.rejects(service.call(ctx, 'storage', 'set', { key: 'k', value: 'v', shared: true }), { code: 'forbidden' });
    await assert.rejects(service.call(ctx, 'storage', 'delete', { key: 'k', shared: true }), { code: 'forbidden' });
    assert.deepEqual(await service.call(ctx, 'storage', 'set', { key: 'k', value: 'v' }), { rev: 1 });
  });
});
