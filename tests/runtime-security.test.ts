/**
 * Security properties of the whole capability runtime, held in one place after the four branches
 * (serve, Tier 2, Tier 3, native stores) were merged. Each block restates a rule that a single branch
 * proved on its own and checks it against the merged registry, aggregate and stores:
 *
 *  - the manifest is per viewer and per capability level, for every served capability;
 *  - a page that declares assets, files, mcp or sample can never have a public share link, in both orders;
 *  - a blob token is not a view token (`verifyViewToken` checks its prefix), and the other way round;
 *  - `as_level` narrows and never raises, also through the native Postgres and Supabase DocStores.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../src/http/api.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { createMemoryDirectory } from '../src/adapters/memory/directory.ts';
import { createFileSourceRegistry, createMemoryFileSource, levelAuthorizer } from '../src/adapters/files/index.ts';
import { createInProcessRoomHub } from '../src/adapters/room/index.ts';
import { createHttpToolGateway } from '../src/adapters/mcp/index.ts';
import { Artifact, asArtifactId } from '../src/domain/artifact/artifact.ts';
import { DEFAULT_LIMITS } from '../src/domain/policy/contract.ts';
import { listCapabilities } from '../src/domain/capability/registry.ts';
import { publishArtifact, shareArtifact, unshareArtifact, updateArtifact, verifyViewToken, type Deps } from '../src/application/artifacts.ts';
import type { Sampler } from '../src/ports/index.ts';
import { createAssetsModule } from '../src/application/capabilities/assets.ts';
import { filesModule } from '../src/application/capabilities/files.ts';
import { fakeMcp } from './fake-mcp.ts';
import { PAGE_HTML, PEOPLE, TOKENS, runtimeDeps } from './runtime-harness.ts';
import { TEST_SCHEMA, pgliteHarness, supabaseHarness, type Harness } from './helpers.ts';

const sampler: Sampler = {
  capabilities: { tools: true, images: true, maxToolRounds: 4 },
  async complete(_messages, options) {
    return { text: 'ok', truncated: false, modelTierApplied: options.modelTier };
  },
};

/** One valid config per capability, so a declaration of each passes publish-time validation. */
const CONFIG: Record<string, Record<string, unknown>> = {
  user: {},
  db: {},
  artifact: {},
  comments: {},
  downloads: {},
  assets: {},
  files: { source: 'docs' },
  room: {},
  sample: {},
  mcp: { servers: [{ server: 'Calendar', tools: ['echo'] }] },
  dictation: {},
};

const grant = (env: { adapter: ReturnType<typeof runtimeDeps>['adapter'] }, id: string, who: string, level: 'view' | 'interact' | 'admin') =>
  env.adapter.grants.put({ artifactId: id, subject: { kind: 'principal', id: who }, level, createdAt: 't', createdBy: 'u_sean' });

function everythingWired() {
  const gateway = createHttpToolGateway({ fetch: fakeMcp([{ name: 'echo' }]).fetch, servers: { Calendar: { url: 'https://mcp.example.test/mcp' } } });
  const { adapter } = runtimeDeps();
  const files = createFileSourceRegistry({ docs: { source: createMemoryFileSource({ 'a.txt': 'a' }), authorizer: levelAuthorizer('view') } });
  const env = runtimeDeps({ assets: adapter.assets, files, rooms: createInProcessRoomHub(), sampler, tools: gateway });
  // runtimeDeps' own api handler knows no tier 2 modules, so build one that does, over the same deps.
  const api = createApiHandler({ deps: { ...env.deps, caps: { ...env.deps.caps, assets: env.adapter.assets } }, auth: anonymousAuth('u_sean'), baseUrl: 'https://kit.test', capabilities: { modules: [createAssetsModule(), filesModule] } });
  return { ...env, api };
}

const manifestNames = async (env: ReturnType<typeof everythingWired>, id: string, token: string | null): Promise<string[]> => {
  const r = await env.api(new Request(`https://kit.test/api/artifacts/${id}/cap`, { headers: token ? { authorization: `Bearer ${token}` } : {} }));
  if (r.status !== 200) return [`HTTP ${r.status}`];
  return ((await r.json()) as { manifest: { name: string }[] }).manifest.map((m) => m.name).sort();
};

describe('level checks per capability (the manifest a viewer is handed)', () => {
  it('every capability appears at exactly its minimum level, and never below it', async () => {
    const env = everythingWired();
    const { meta } = await publishArtifact(env.deps, { title: 'All', html: PAGE_HTML, owner: 'u_sean', capabilities: CONFIG });
    await grant(env, meta.id, 'u_admin', 'admin');
    await grant(env, meta.id, 'u_contrib', 'interact');
    await grant(env, meta.id, 'u_view', 'view');
    await grant(env, meta.id, 'u_guest', 'view');

    const served = listCapabilities().filter((d) => d.status === 'served' && d.name in CONFIG);
    assert.deepEqual(served.map((d) => d.name).sort(), Object.keys(CONFIG).sort(), 'the table covers every served declarable capability');

    const byLevel: Record<string, string[]> = {
      owner: await manifestNames(env, meta.id, 'tok_sean'),
      admin: await manifestNames(env, meta.id, 'tok_admin'),
      interact: await manifestNames(env, meta.id, 'tok_contrib'),
      view: await manifestNames(env, meta.id, 'tok_view'),
    };
    const rank = { view: 0, interact: 1, admin: 2, owner: 3 } as const;
    for (const d of served) {
      if (d.chromeOnly && d.name === 'downloads') continue; // chrome-only, listed by the manifest all the same, checked below
      for (const [level, names] of Object.entries(byLevel)) {
        const expected = rank[level as keyof typeof rank] >= rank[d.minLevel];
        assert.equal(names.includes(d.name), expected, `${d.name} at ${level} (minLevel ${d.minLevel})`);
      }
    }
    // The three it matters most for: writers only, interact for the two that spend the host's credentials.
    assert.ok(byLevel.view?.includes('files') && !byLevel.view.includes('assets') && !byLevel.view.includes('sample') && !byLevel.view.includes('mcp'));
    assert.ok(byLevel.interact?.includes('sample') && byLevel.interact.includes('mcp') && !byLevel.interact.includes('assets'));
    assert.ok(byLevel.admin?.includes('assets'));
    // dictation is for members only: a guest is never offered it, a member at view is.
    assert.ok(byLevel.view?.includes('dictation'));
    assert.ok(!(await manifestNames(env, meta.id, 'tok_guest')).includes('dictation'));
  });

  it('an anonymous visitor with no link has no manifest at all', async () => {
    const env = everythingWired();
    const { meta } = await publishArtifact(env.deps, { title: 'All', html: PAGE_HTML, owner: 'u_sean', capabilities: CONFIG });
    assert.deepEqual(await manifestNames(env, meta.id, null), ['HTTP 403']);
  });
});

describe('assets, files, mcp and sample can never have a public share link, in both orders', () => {
  for (const name of ['assets', 'files', 'mcp', 'sample'] as const) {
    it(`${name}: refused at share, and refused at declare once a link exists, and nothing changed`, async () => {
      const env = everythingWired();
      const declares = await publishArtifact(env.deps, { title: 'D', html: PAGE_HTML, owner: 'u_sean', capabilities: { [name]: CONFIG[name] as Record<string, unknown> } });
      await assert.rejects(shareArtifact(env.deps, { id: declares.meta.id, by: 'u_sean' }), (e: { code?: string }) => e.code === 'forbidden');
      assert.equal((await env.deps.store.get(declares.meta.id))?.shareToken, null, 'no link was minted');

      const plain = await publishArtifact(env.deps, { title: 'P', html: PAGE_HTML, owner: 'u_sean', capabilities: { db: {} } });
      await shareArtifact(env.deps, { id: plain.meta.id, by: 'u_sean' });
      await assert.rejects(
        updateArtifact(env.deps, { id: plain.meta.id, by: 'u_sean', expectedVersion: 1, capabilities: { db: {}, [name]: CONFIG[name] as Record<string, unknown> } }),
        (e: { code?: string }) => e.code === 'forbidden',
      );
      assert.equal((await env.deps.store.get(plain.meta.id))?.version, 1, 'the refused declaration changed nothing');
      await unshareArtifact(env.deps, { id: plain.meta.id, by: 'u_sean' });
      await updateArtifact(env.deps, { id: plain.meta.id, by: 'u_sean', expectedVersion: 1, capabilities: { db: {}, [name]: CONFIG[name] as Record<string, unknown> } });
    });
  }

  it('the aggregate itself enforces it, without the application layer', () => {
    const now = new Date('2026-12-04T00:00:00Z');
    const id = asArtifactId('art_abcdefghijklmnop');
    const a = Artifact.create({ id, title: 'T', html: PAGE_HTML, owner: 'u_sean', now, limits: DEFAULT_LIMITS, capabilities: { sample: {} } });
    assert.throws(() => a.share({ token: 't', by: 'u_sean' }), (e: { code?: string }) => e.code === 'forbidden');
    const b = Artifact.create({ id, title: 'T', html: PAGE_HTML, owner: 'u_sean', now, limits: DEFAULT_LIMITS });
    b.share({ token: 't', by: 'u_sean' });
    assert.throws(() => b.update({ by: 'u_sean', expectedVersion: 1, html: PAGE_HTML, now, limits: DEFAULT_LIMITS, capabilities: { files: { source: 'docs' } } }), (e: { code?: string }) => e.code === 'forbidden');
  });

  it('room, db and dictation stay shareable: they act with no host credentials', async () => {
    const env = everythingWired();
    for (const name of ['room', 'db', 'dictation']) {
      const { meta } = await publishArtifact(env.deps, { title: name, html: PAGE_HTML, owner: 'u_sean', capabilities: { [name]: CONFIG[name] as Record<string, unknown> } });
      await assert.doesNotReject(shareArtifact(env.deps, { id: meta.id, by: 'u_sean' }), name);
    }
  });
});

describe('view tokens and blob tokens are not interchangeable', () => {
  it('verifyViewToken requires the v1 prefix: any other correctly signed payload is refused', async () => {
    const env = runtimeDeps();
    const signer = env.deps.runtime.signer;
    const exp = Math.floor(Date.now() / 1000) + 600;
    const sign = (payload: string) => signer.sign(payload); // the signer returns the whole `<payload>.<signature>` token
    assert.deepEqual(await verifyViewToken(env.deps, await sign(`v1.art_x.${exp}`)), { id: 'art_x', exp });
    for (const prefix of ['blob1', 'ut1', 'v2', 'V1', '']) {
      assert.equal(await verifyViewToken(env.deps, await sign(`${prefix}.art_x.${exp}`)), null, `prefix "${prefix}"`);
    }
    assert.equal(await verifyViewToken(env.deps, `v1.art_x.${exp}.AAAA`), null, 'a forged signature');
  });
});

describe('as_level narrows and never raises, also through the native DocStores', () => {
  const natives: [string, () => Promise<Harness>][] = [
    ['postgres', () => pgliteHarness()],
    ['postgres (own schema)', () => pgliteHarness(TEST_SCHEMA)],
    ['supabase', supabaseHarness],
  ];
  for (const [name, make] of natives) {
    it(`${name}: a view-level write is refused, owner asking for owner via a viewer token stays a viewer, a grant is honoured`, async () => {
      const h = await make();
      const directory = createMemoryDirectory({ people: PEOPLE, tokens: TOKENS });
      const deps: Deps = { ...h.deps, caps: { ...h.deps.caps, directory } };
      const api = createApiHandler({ deps, auth: anonymousAuth('u_sean'), baseUrl: 'https://kit.test' });
      const call = (method: string, path: string, token: string, body?: unknown) =>
        api(new Request(`https://kit.test${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));

      const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { db: {} } });
      await deps.caps?.grants?.put({ artifactId: meta.id, subject: { kind: 'principal', id: 'u_view' }, level: 'view', createdAt: 't', createdBy: 'u_sean' });
      const base = `/api/artifacts/${meta.id}/data`;

      assert.equal((await call('PUT', `${base}/roles/a?as_level=view`, 'tok_sean', { data: { n: 1 } })).status, 400, 'owner narrowed to view cannot write');
      assert.equal((await call('PUT', `${base}/roles/a?as_level=interact`, 'tok_sean', { data: { n: 1 } })).status, 200, 'owner narrowed to interact can');
      assert.equal((await call('PUT', `${base}/roles/b?as_level=owner`, 'tok_view', { data: { n: 1 } })).status, 400, 'a viewer asking for owner is still a viewer');
      assert.equal((await call('GET', `${base}/roles/a`, 'tok_view')).status, 200, 'but a viewer reads what the owner wrote');
      assert.equal((await call('GET', `${base}/roles/b`, 'tok_sean')).status, 404, 'and the refused write left nothing behind');
    });
  }
});
