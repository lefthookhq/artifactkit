import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../src/http/api.ts';
import { createArtifactTools } from '../src/mcp/tools.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { createMemoryTicketLedger } from '../src/adapters/memory/tickets.ts';
import { getArtifact, listArtifacts, publishArtifact, updateArtifact, updateArtifactDetailed, type Deps } from '../src/application/artifacts.ts';
import type { PagePolicy } from '../src/application/page-policy.ts';
import { DomainError, invalid } from '../src/domain/errors.ts';
import { DEFAULT_LIMITS, validatePage } from '../src/domain/policy/contract.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const BASE = 'https://kit.test';
const FRAGMENT = '<title>Q</title><style>b{}</style><h1>Hi</h1>';
const auth = bearerAuth({ tok_sean: 'alex' });
const headers = { authorization: 'Bearer tok_sean', 'content-type': 'application/json' };

async function setup(pages?: PagePolicy) {
  const h = await memoryHarness();
  const deps: Deps = { ...h.deps, ...(pages ? { pages } : {}), caps: { ...h.deps.caps, tickets: createMemoryTicketLedger() } };
  const tools = createArtifactTools(deps, { auth: bearerAuth({ tok_sean: 'alex' }), baseUrl: BASE });
  const api = createApiHandler({ deps, auth, baseUrl: BASE });
  return { deps, tools, api };
}

const text = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text) as Record<string, any>;
const callTool = async (t: ReturnType<typeof createArtifactTools>, name: string, args: Record<string, unknown>) =>
  text((await t.call(name, args, { authorization: 'Bearer tok_sean' } as never)) as never);

test('default policy: behaviour and results are unchanged, and no note field appears', async () => {
  const { deps, tools } = await setup();
  await assert.rejects(publishArtifact(deps, { title: 'T', html: FRAGMENT, owner: 'alex' }), /complete HTML document/);
  const plain = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  assert.deepEqual(Object.keys(plain), ['meta']);
  const bare = await updateArtifact(deps, { id: plain.meta.id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Hi') });
  assert.equal(bare.version, 2);
  assert.equal('meta' in bare, false, 'updateArtifact still returns bare metadata');
  const viaTool = await callTool(tools, 'artifact_publish', { title: 'T', html: PAGE });
  assert.equal('note' in viaTool, false);
  assert.equal('notes' in viaTool, false);
});

test('a policy that supplies nothing is the default policy', async () => {
  const { deps } = await setup({});
  await assert.rejects(publishArtifact(deps, { title: 'T', html: FRAGMENT, owner: 'alex' }), /complete HTML document/);
  const wrapped = await publishArtifact(deps, { title: 'T', html: FRAGMENT, owner: 'alex', normalize: true });
  assert.equal(wrapped.notes?.length, 1);
});

test('a host validator receives the page and the limits, and can reject in its own words', async () => {
  const seen: { html: string; maxBytes: number }[] = [];
  const { deps } = await setup({
    validate(html, limits) {
      seen.push({ html, maxBytes: limits.maxBytes });
      if (html.includes('FORBIDDEN')) throw invalid('Host rule: that word is not allowed', { problems: ['no FORBIDDEN'] });
      return validatePage(html, limits);
    },
  });
  await assert.rejects(
    publishArtifact(deps, { title: 'T', html: PAGE.replace('World', 'FORBIDDEN'), owner: 'alex' }),
    (e: unknown) => e instanceof DomainError && e.code === 'invalid' && e.message === 'Host rule: that word is not allowed' && (e.detail.problems as string[])[0] === 'no FORBIDDEN',
  );
  assert.equal((await listArtifacts(deps, 'alex')).length, 0, 'nothing was stored');
  const ok = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  assert.equal(ok.meta.version, 1);
  assert.equal(seen.at(-1)?.maxBytes, DEFAULT_LIMITS.maxBytes);
  assert.equal(seen.at(-1)?.html, PAGE);
});

test('a host validator can accept a page the kit would refuse, and the recorded size is measured by the kit', async () => {
  const { deps } = await setup({ validate: () => ({ bytes: 1, warnings: ['host says fine'] }) });
  const html = '<p>no document at all</p>';
  const { meta } = await publishArtifact(deps, { title: 'T', html, owner: 'alex' });
  assert.equal(meta.versions[0]?.bytes, Buffer.byteLength(html));
});

test('the size limit still holds under a host validator', async () => {
  const { deps } = await setup({ validate: () => ({ bytes: 0, warnings: [] }) });
  const small = { ...deps, limits: { ...DEFAULT_LIMITS, maxBytes: 100 } };
  await assert.rejects(publishArtifact(small, { title: 'T', html: PAGE + 'x'.repeat(200), owner: 'alex' }), /limit is/);
});

test('a fragment wrapped on request carries a note; a complete document carries none', async () => {
  const { deps } = await setup();
  const wrapped = await publishArtifact(deps, { title: 'T', html: FRAGMENT, owner: 'alex', normalize: true });
  assert.deepEqual(wrapped.notes?.map((n) => n.code), ['wrapped_fragment']);
  assert.match(wrapped.notes![0]!.message, /fragment/);
  const complete = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', normalize: true });
  assert.equal(complete.notes, undefined);
});

test('a host that always wraps ignores `requested`, and its own note text is what the agent sees', async () => {
  const { tools } = await setup({
    normalize: ({ html }) => ({ html: html.includes('<html') ? html : `<!doctype html><html><body>${html}</body></html>`, notes: html.includes('<html') ? [] : [{ code: 'host_wrap', message: 'Host wrapped it' }] }),
  });
  const out = await callTool(tools, 'artifact_publish', { title: 'T', html: '<h1>Hi</h1>' });
  assert.equal(out.note, 'Host wrapped it');
  assert.deepEqual(out.notes, [{ code: 'host_wrap', message: 'Host wrapped it' }]);
});

test('several notes give `notes` and no single `note`', async () => {
  const { tools } = await setup({
    normalize: ({ html }) => ({ html, notes: [{ code: 'a', message: 'one' }, { code: 'b', message: 'two' }] }),
  });
  const out = await callTool(tools, 'artifact_publish', { title: 'T', html: PAGE });
  assert.equal(out.notes.length, 2);
  assert.equal('note' in out, false);
});

test('an edit that breaks the policy after it is applied is refused, and the artifact keeps its version', async () => {
  const { deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  await assert.rejects(
    updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, edits: [{ oldStr: '<!doctype html><html>', newStr: '<main>' }] }),
    /complete HTML document/,
  );
  assert.equal((await getArtifact(deps, meta.id)).meta.version, 1);
});

test('edits go through the host validator, after they are applied', async () => {
  const { deps } = await setup({
    validate(html, limits) {
      if (html.includes('FORBIDDEN')) throw invalid('Host rule: no FORBIDDEN');
      return validatePage(html, limits);
    },
  });
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  await assert.rejects(
    updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, edits: [{ oldStr: 'World', newStr: 'FORBIDDEN' }] }),
    /Host rule: no FORBIDDEN/,
  );
  const ok = await updateArtifactDetailed(deps, { id: meta.id, by: 'alex', expectedVersion: 1, edits: [{ oldStr: 'World', newStr: 'Fine' }] });
  assert.equal(ok.meta.version, 2);
  assert.equal(ok.notes, undefined);
});

test('updateArtifactDetailed returns meta and notes; updateArtifact stays bare', async () => {
  const { deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  const detailed = await updateArtifactDetailed(deps, { id: meta.id, by: 'alex', expectedVersion: 1, html: FRAGMENT, normalize: true });
  assert.equal(detailed.meta.version, 2);
  assert.deepEqual(detailed.notes?.map((n) => n.code), ['wrapped_fragment']);
});

test('an update by someone who may not write never reaches the host policy', async () => {
  let calls = 0;
  const { deps } = await setup({ normalize: ({ html }) => { calls += 1; return { html, notes: [] }; } });
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  const before = calls;
  await assert.rejects(updateArtifact(deps, { id: meta.id, by: 'mallory', expectedVersion: 1, html: PAGE }), (e: unknown) => e instanceof DomainError && e.code === 'forbidden');
  assert.equal(calls, before);
});

test('notes surface in the tool results for publish and update', async () => {
  const { tools } = await setup();
  const published = await callTool(tools, 'artifact_publish', { title: 'T', html: FRAGMENT, normalize: true });
  assert.equal(published.notes[0].code, 'wrapped_fragment');
  assert.equal(published.note, published.notes[0].message);
  const updated = await callTool(tools, 'artifact_update', { id: published.id, expectedVersion: 1, html: `${FRAGMENT}<p>more</p>`, normalize: true });
  assert.equal(updated.version, 2);
  assert.equal(updated.note, updated.notes[0].message);
  const plain = await callTool(tools, 'artifact_update', { id: published.id, expectedVersion: 2, html: PAGE });
  assert.equal('note' in plain, false);
});

test('notes surface in REST responses and upload redemption', async () => {
  const { api } = await setup();
  const post = await api(new Request(`${BASE}/api/artifacts`, { method: 'POST', headers, body: JSON.stringify({ title: 'T', html: FRAGMENT, normalize: true }) }));
  assert.equal(post.status, 201);
  const created = (await post.json()) as Record<string, any>;
  assert.equal(created.notes[0].code, 'wrapped_fragment');
  assert.equal(created.note, created.notes[0].message);

  const patch = await api(new Request(`${BASE}/api/artifacts/${created.id}`, { method: 'PATCH', headers, body: JSON.stringify({ expectedVersion: 1, html: FRAGMENT, normalize: true }) }));
  assert.equal(patch.status, 200);
  assert.equal(((await patch.json()) as Record<string, any>).notes[0].code, 'wrapped_fragment');

  const ticket = await api(new Request(`${BASE}/api/uploads`, { method: 'POST', headers, body: JSON.stringify({ operation: 'publish', title: 'U', normalize: true }) }));
  const { url } = (await ticket.json()) as { url: string };
  const put = await api(new Request(url, { method: 'PUT', body: FRAGMENT }));
  assert.equal(put.status, 201);
  assert.equal(((await put.json()) as Record<string, any>).notes[0].code, 'wrapped_fragment');

  const clean = await api(new Request(`${BASE}/api/artifacts`, { method: 'POST', headers, body: JSON.stringify({ title: 'T', html: PAGE }) }));
  const body = (await clean.json()) as Record<string, any>;
  assert.equal('note' in body || 'notes' in body, false);
});

test('a validator that throws, or returns nonsense, fails closed and leaks nothing of its own error', async () => {
  for (const validate of [
    () => { throw new Error('db password is hunter2'); },
    () => undefined as never,
    () => ({ bytes: 'many', warnings: [] }) as never,
    () => ({ bytes: 1 }) as never,
  ]) {
    const { deps } = await setup({ validate });
    await assert.rejects(
      publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' }),
      (e: unknown) => e instanceof DomainError && e.code === 'invalid' && !/hunter2/.test(e.message) && /could not be checked/.test(e.message),
    );
    assert.equal((await listArtifacts(deps, 'alex')).length, 0);
  }
});

test('a normalizer that throws or returns nonsense fails closed on publish and on update', async () => {
  const bad: PagePolicy[] = [
    { normalize: () => { throw new Error('boom'); } },
    { normalize: () => null as never },
    { normalize: () => ({ html: 5 }) as never },
    { normalize: ({ html }) => ({ html, notes: [{ code: 1 }] }) as never },
    { normalize: ({ html }) => ({ html, notes: 'x' }) as never },
  ];
  for (const pages of bad) {
    const { deps } = await setup();
    const seeded = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
    const guarded: Deps = { ...deps, pages };
    await assert.rejects(publishArtifact(guarded, { title: 'T', html: PAGE, owner: 'alex' }), /could not be checked/);
    await assert.rejects(updateArtifact(guarded, { id: seeded.meta.id, by: 'alex', expectedVersion: 1, html: PAGE }), /could not be checked/);
    assert.equal((await getArtifact(deps, seeded.meta.id)).meta.version, 1);
  }
});

test('through the tools a failing validator is an invalid answer, not an internal error', async () => {
  const { tools } = await setup({ validate: () => { throw new Error('secret detail'); } });
  const result = await tools.call('artifact_publish', { title: 'T', html: PAGE }, { authorization: 'Bearer tok_sean' } as never);
  assert.equal((result as { isError?: boolean }).isError, true);
  const body = text(result as never);
  assert.equal(body.error, 'invalid');
  assert.doesNotMatch(JSON.stringify(body), /secret detail/);
});

test('a class-based policy keeps its receiver for both hooks', async () => {
  class Host implements PagePolicy {
    calls = 0;
    normalize({ html }: { html: string }) { this.calls += 1; return { html, notes: [] }; }
    validate(html: string, limits: typeof DEFAULT_LIMITS) { this.calls += 1; return validatePage(html, limits); }
  }
  const host = new Host();
  const { deps } = await setup(host);
  await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  assert.equal(host.calls, 2);
});
