/**
 * Version search: the public-contract addition a Product Hunt commenter asked for — find the text you
 * wrote in a version that is no longer current. Loose text by default, regex on request, every bound
 * enforced, and a snippet that is text a person could read.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactTools } from '../src/mcp/tools.ts';
import { createApiHandler } from '../src/http/api.ts';
import { createHttpToolGateway } from '../src/adapters/mcp/http-gateway.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { searchVersions, reduceHtml, SEARCH_BOUNDS, type SearchResult } from '../src/application/search.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { fakeMcp, type FakeTool } from './fake-mcp.ts';
import { memoryHarness } from './helpers.ts';

const page = (body: string) => `<!doctype html><html><head><title>Doc</title><style>.x{color:red}</style></head><body>${body}</body></html>`;

/** MCP results are JSON in a text block; the shape differs per tool, so the caller names it. */
const payload = <T = unknown>(result: { content: { text: string }[] }): T => JSON.parse(result.content[0]!.text) as T;

test('text search finds a term in an old version, and in another artifact', async () => {
  const harness = await memoryHarness();
  const t = createArtifactTools(harness.deps, { auth: anonymousAuth('sean') });

  const created = payload<{ id: string }>(await t.call('artifact_publish', { title: 'Roadmap', html: page('<h1>Q1</h1><p>alpha roadmap</p>') }));
  await t.call('artifact_update', {
    id: created.id,
    expectedVersion: 1,
    edits: [{ oldStr: 'alpha roadmap', newStr: 'beta roadmap' }],
  });
  const other = payload<{ id: string }>(await t.call('artifact_publish', { title: 'Launch', html: page('<p>alpha launch notes</p>') }));

  // `alpha` exists only in version 1 of the first artifact, and in the second artifact's only version.
  const found = payload<SearchResult>(await t.call('artifact_search', { query: 'alpha' }));
  assert.deepEqual(
    found.matches.map((m) => [m.title, m.version]).sort(),
    [['Launch', 1], ['Roadmap', 1]],
  );
  for (const match of found.matches) {
    assert.equal(match.artifactId, match.title === 'Launch' ? other.id : created.id);
    assert.match(match.snippet, /alpha/i);
    assert.doesNotMatch(match.snippet, /[<>]/, 'a snippet is plain text, never HTML');
    assert.match(match.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  }
  assert.deepEqual(found.scanned, { artifacts: 2, versions: 3, truncated: false });

  // The current version no longer says `alpha`, so narrowing to that artifact proves the old one was read.
  const narrowed = payload<SearchResult>(await t.call('artifact_search', { query: 'alpha', artifactId: created.id }));
  assert.deepEqual(narrowed.matches.map((m) => m.version), [1]);

  const beta = payload<SearchResult>(await t.call('artifact_search', { query: 'beta' }));
  assert.deepEqual(beta.matches.map((m) => [m.title, m.version]), [['Roadmap', 2]]);
});

test('every whitespace-separated term must appear, in any case', async () => {
  const harness = await memoryHarness();
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  const { meta } = await publishArtifact(harness.deps, {
    title: 'Plan',
    html: page('<p>The Quarterly PLAN covers partners</p>'),
    owner: 'sean',
  });

  const both = await searchVersions(harness.deps, { owner: 'sean', query: 'QUARTERLY partners' });
  assert.deepEqual(both.matches.map((m) => m.version), [1]);

  const missingTerm = await searchVersions(harness.deps, { owner: 'sean', query: 'quarterly customers' });
  assert.deepEqual(missingTerm.matches, []);
  assert.equal(missingTerm.scanned.versions, 1, 'a miss still scanned the version');
  assert.equal(missingTerm.scanned.truncated, false);

  const noMatch = await searchVersions(harness.deps, { owner: 'sean', query: 'nothing-here' });
  assert.deepEqual(noMatch.matches, []);
  assert.equal(meta.version, 1);

  // Another owner's listing is empty, not an error, and their text is unreachable.
  const foreign = await searchVersions(harness.deps, { owner: 'priya', query: 'quarterly' });
  assert.deepEqual(foreign.matches, []);
  await assert.rejects(
    searchVersions(harness.deps, { owner: 'priya', query: 'quarterly', artifactId: meta.id }),
    (error: { code: string }) => error.code === 'forbidden',
  );
});

test('an empty, oversized or unknown-artifact query is a clear error', async () => {
  const harness = await memoryHarness();
  await assert.rejects(searchVersions(harness.deps, { owner: 'sean', query: '   ' }), /query is required/);
  await assert.rejects(
    searchVersions(harness.deps, { owner: 'sean', query: 'x'.repeat(SEARCH_BOUNDS.maxQueryChars + 1) }),
    /max 200 characters/,
  );
  await assert.rejects(
    searchVersions(harness.deps, { owner: 'sean', query: 'x', artifactId: 'art_0000000000000000' }),
    (error: { code: string }) => error.code === 'not_found',
  );
  await assert.rejects(searchVersions(harness.deps, { owner: 'sean', query: 'x', mode: 'fuzzy' as never }), /mode is "text" or "regex"/);
});

test('regex is opt-in, matches case-insensitively, and an invalid pattern names the fix', async () => {
  const harness = await memoryHarness();
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  await publishArtifact(harness.deps, { title: 'Notes', html: page('<p>Release 2026-03-14 shipped</p>'), owner: 'sean' });

  const dated = await searchVersions(harness.deps, { owner: 'sean', query: 'release \\d{4}-\\d{2}-\\d{2}', mode: 'regex' });
  assert.equal(dated.matches.length, 1);
  assert.match(dated.matches[0]!.snippet, /Release 2026-03-14/);

  // Text mode treats the same string literally; it is not a pattern.
  const literal = await searchVersions(harness.deps, { owner: 'sean', query: 'release \\d{4}', mode: 'text' });
  assert.deepEqual(literal.matches, []);

  await assert.rejects(
    searchVersions(harness.deps, { owner: 'sean', query: 'release (', mode: 'regex' }),
    /does not compile as a regular expression.*text/s,
  );
});

test('a snippet is reduced text: no tags, no script, no style, entities decoded', async () => {
  const harness = await memoryHarness();
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  await publishArtifact(harness.deps, {
    title: 'Hostile',
    html: `<!doctype html><html><head><title>t</title>
      <style>.hidden-rule{color:teal}</style>
      <script>const SECRET_TOKEN = "hunter2";</script>
    </head><body>
      <template><p>template-only text</p></template>
      <h1 class="hero" data-x="1">The <b>best</b> plan &amp; budget</h1>
      <noscript>enable js</noscript>
    </body></html>`,
    owner: 'sean',
  });

  const found = await searchVersions(harness.deps, { owner: 'sean', query: 'best plan' });
  assert.equal(found.matches.length, 1);
  const snippet = found.matches[0]!.snippet;
  assert.match(snippet, /The best plan & budget/);
  assert.doesNotMatch(snippet, /<|>|SECRET_TOKEN|hunter2|hidden-rule|template-only|enable js/);
  assert.ok(snippet.length <= SEARCH_BOUNDS.snippetChars + 2, 'about 160 characters');

  // Script and style contents are not searchable at all.
  for (const query of ['SECRET_TOKEN', 'hidden-rule', 'template-only']) {
    assert.deepEqual((await searchVersions(harness.deps, { owner: 'sean', query })).matches, [], `${query} is not prose`);
  }

  assert.equal(reduceHtml('<p>a &amp; b &#39;c&#39; &nbsp; d</p>'), "a & b 'c' d");
  assert.equal(reduceHtml('<p>a &amp;lt; b</p>'), 'a &lt; b', 'one decode pass, never two');
});

test('the match limit stops the walk and says so', async () => {
  const harness = await memoryHarness();
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  for (const title of ['One', 'Two', 'Three']) {
    await publishArtifact(harness.deps, { title, html: page('<p>shared token here</p>'), owner: 'sean' });
  }

  const capped = await searchVersions(harness.deps, { owner: 'sean', query: 'shared', limit: 1 });
  assert.equal(capped.matches.length, 1);
  assert.equal(capped.scanned.truncated, true);

  const roomy = await searchVersions(harness.deps, { owner: 'sean', query: 'shared', limit: 3 });
  assert.equal(roomy.matches.length, 3);
  assert.equal(roomy.scanned.truncated, false);

  await assert.rejects(searchVersions(harness.deps, { owner: 'sean', query: 'shared', limit: 0 }), /positive integer/);
});

test('the artifact bound stops the walk and says so', async () => {
  const harness = await memoryHarness();
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  for (let i = 0; i < SEARCH_BOUNDS.maxArtifacts + 1; i += 1) {
    await publishArtifact(harness.deps, { title: `A${i}`, html: page('<p>numbered token</p>'), owner: 'sean' });
  }

  // 51 artifacts exist; the walk stops at 50 and says so, even though every one of them would match.
  const found = await searchVersions(harness.deps, { owner: 'sean', query: 'numbered' });
  assert.equal(found.scanned.artifacts, SEARCH_BOUNDS.maxArtifacts);
  assert.equal(found.matches.length, SEARCH_BOUNDS.maxMatches);
  assert.equal(found.scanned.truncated, true);
});

test('the version and byte bounds stop the walk and say so', async () => {
  const adapter = createMemoryAdapter();
  const harness = await memoryHarness();

  // 201 versions of one artifact, written straight to the store: the body content is what matters here.
  const many = SEARCH_BOUNDS.maxVersions + 1;
  const id = 'art_0000000000000000' as const;
  await adapter.store.put({
    id: id as never,
    title: 'Long',
    description: '',
    owner: 'sean',
    version: many,
    versions: Array.from({ length: many }, (_, i) => ({
      version: i + 1,
      bytes: 40,
      createdAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'sean',
    })),
    shareToken: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  for (let v = 1; v <= many; v += 1) await adapter.bodies.put(`${id}/${v}`, page('<p>filler</p>'));

  // A query nothing contains, so every version is read and only the version bound can stop the walk.
  const versionsCapped = await searchVersions({ ...harness.deps, store: adapter.store, bodies: adapter.bodies }, { owner: 'sean', query: 'absent-term' });
  assert.equal(versionsCapped.scanned.versions, SEARCH_BOUNDS.maxVersions);
  assert.equal(versionsCapped.scanned.truncated, true);

  // 2.5 MB pages against a 4 MB budget: the second page cannot fit, so the oldest is never read.
  const big = (body: string) => `<!doctype html><html><body><p>${'a'.repeat(2.5 * 1024 * 1024)}</p><p>${body}</p></body></html>`;
  const bigAdapter = createMemoryAdapter();
  await bigAdapter.store.put({
    id: 'art_1111111111111111' as never,
    title: 'Big',
    description: '',
    owner: 'sean',
    version: 3,
    versions: [1, 2, 3].map((version) => ({ version, bytes: big('').length, createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'sean' })),
    shareToken: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  await bigAdapter.bodies.put('art_1111111111111111/3', big('newer'));
  await bigAdapter.bodies.put('art_1111111111111111/2', big('newer still'));
  await bigAdapter.bodies.put('art_1111111111111111/1', big('TARGET'));

  const bytesCapped = await searchVersions({ ...harness.deps, store: bigAdapter.store, bodies: bigAdapter.bodies }, { owner: 'sean', query: 'TARGET' });
  assert.equal(bytesCapped.scanned.versions, 1, 'the second 2 MB page would cross 4 MB');
  assert.equal(bytesCapped.scanned.truncated, true);
  assert.deepEqual(bytesCapped.matches, []);
});

test('artifact_search appears in tools/list and round-trips through the MCP client', async () => {
  const harness = await memoryHarness();
  const tools = createArtifactTools(harness.deps, { auth: anonymousAuth('sean') });
  await tools.call('artifact_publish', { title: 'Roadmap', html: page('<p>kept promise</p>') });

  const spec = tools.specs.find((s) => s.name === 'artifact_search');
  assert.ok(spec, 'the tool is on the surface');
  assert.deepEqual(spec.annotations, { readOnlyHint: true, openWorldHint: false });
  assert.deepEqual(spec.inputSchema.required, ['query']);

  // The real client, handshake and all, against a server that serves this tool surface.
  const fake = fakeMcp(
    tools.specs.map((s): FakeTool => ({
      name: s.name,
      description: s.description,
      inputSchema: s.inputSchema,
      ...(s.annotations ? { annotations: s.annotations as NonNullable<FakeTool['annotations']> } : {}),
      run: (args) => tools.call(s.name, args),
    })),
  );
  const gateway = createHttpToolGateway({ fetch: fake.fetch, servers: { Artifacts: { url: 'https://mcp.example.test/mcp' } } });
  const listed = await gateway.listTools('Artifacts');
  assert.ok(listed.some((tool) => tool.name === 'artifact_search' && tool.annotations?.readOnlyHint === true));

  const result = await gateway.callTool('Artifacts', 'artifact_search', { query: 'promise' });
  assert.equal(result.isError, false);
  const found = JSON.parse((result.content as { text?: string }[]).map((part) => part.text ?? '').join('')) as SearchResult;
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0]!.title, 'Roadmap');
});

test('REST search returns the same shape as the tool', async () => {
  const harness = await memoryHarness();
  const handler = createApiHandler({ deps: harness.deps, auth: anonymousAuth('sean'), baseUrl: 'https://artifactkit.dev' });
  const call = (method: string, path: string, body?: unknown) =>
    handler(new Request(`https://artifactkit.dev${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));

  const created = (await (await call('POST', '/api/artifacts', { title: 'Spec', html: page('<p>draft pricing</p>') })).json()) as { id: string };
  await call('PATCH', `/api/artifacts/${created.id}`, { expectedVersion: 1, edits: [{ oldStr: 'draft pricing', newStr: 'final pricing' }] });

  const response = await call('GET', `/api/artifacts/search?q=draft&artifactId=${created.id}`);
  assert.equal(response.status, 200);
  const found = (await response.json()) as SearchResult;
  assert.deepEqual(found.matches.map((m) => [m.artifactId, m.version]), [[created.id, 1]]);
  assert.deepEqual(found.scanned, { artifacts: 1, versions: 2, truncated: false });

  const regex = await call('GET', '/api/artifacts/search?q=final%20pri.*&mode=regex');
  assert.equal(((await regex.json()) as SearchResult).matches.length, 1);

  const invalid = await call('GET', '/api/artifacts/search?q=final%20(&mode=regex');
  assert.equal(invalid.status, 400);
  assert.match(((await invalid.json()) as { message: string }).message, /does not compile/);

  const empty = await call('GET', '/api/artifacts/search?q=');
  assert.equal(empty.status, 400);

  const wrongMethod = await call('POST', '/api/artifacts/search', {});
  assert.equal(wrongMethod.status, 405);

  assert.ok(handler.routes.some((route) => route.method === 'GET' && route.path === '/api/artifacts/search'));
});
