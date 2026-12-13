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
  const created = payload<{ id: string }>(
    await tools.call('artifact_publish', { title: 'Roadmap', html: page('<p>kept promise</p>') }),
  );
  // Version 2 drops the text: a round-trip that only reads the current version must miss it.
  await tools.call('artifact_update', {
    id: created.id,
    expectedVersion: 1,
    edits: [{ oldStr: 'kept promise', newStr: 'retired promise' }],
  });

  const spec = tools.specs.find((s) => s.name === 'artifact_search');
  assert.ok(spec, 'the tool is on the surface');
  assert.deepEqual(spec.annotations, { readOnlyHint: true, openWorldHint: false });
  assert.deepEqual(spec.inputSchema.required, ['query']);
  assert.equal((spec.inputSchema.properties as Record<string, { type: string }>).limit?.type, 'integer');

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

  const result = await gateway.callTool('Artifacts', 'artifact_search', { query: 'kept' });
  assert.equal(result.isError, false);
  const found = JSON.parse((result.content as { text?: string }[]).map((part) => part.text ?? '').join('')) as SearchResult;
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0]!.title, 'Roadmap');
  assert.equal(found.matches[0]!.version, 1, 'the historical version is the one that still says "kept"');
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
  // A second artifact also matches 'draft', so artifactId and limit have something to narrow and cap.
  const other = (await (await call('POST', '/api/artifacts', { title: 'Spec two', html: page('<p>draft notes</p>') })).json()) as { id: string };
  await call('PATCH', `/api/artifacts/${other.id}`, { expectedVersion: 1, edits: [{ oldStr: 'draft notes', newStr: 'final notes' }] });

  const response = await call('GET', `/api/artifacts/search?q=draft&artifactId=${created.id}`);
  assert.equal(response.status, 200);
  const found = (await response.json()) as SearchResult;
  assert.deepEqual(found.matches.map((m) => [m.artifactId, m.version]), [[created.id, 1]]);
  assert.deepEqual(found.scanned, { artifacts: 1, versions: 2, truncated: false }, 'artifactId narrowed the walk');

  // Without the narrowing both artifacts match; limit=1 caps the answer and says a bound did it.
  const all = (await (await call('GET', '/api/artifacts/search?q=draft')).json()) as SearchResult;
  assert.equal(all.matches.length, 2);
  assert.equal(all.scanned.artifacts, 2);
  const capped = await call('GET', '/api/artifacts/search?q=draft&limit=1');
  const one = (await capped.json()) as SearchResult;
  assert.equal(one.matches.length, 1, 'limit stopped the walk');
  assert.equal(one.scanned.truncated, true);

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

test('reducer: a quoted >, an unclosed svg/noscript, and escaped markup never reach text', async () => {
  // A `>` inside a quoted attribute value does not end the tag, so hidden attribute text cannot leak.
  assert.equal(reduceHtml('<div title="a > SECRET">visible prose</div>'), 'visible prose');
  assert.equal(reduceHtml('<div title="a > b" class="x">visible prose</div>'), 'visible prose');
  // Comments may contain `>` without ending early.
  assert.equal(reduceHtml('a<!-- hidden > SECRET -->b'), 'a b');

  // An unclosed raw element runs to the end of the document instead of leaking its contents.
  assert.equal(reduceHtml('<svg><text>SVG_ONLY</text>x'), '');
  assert.equal(reduceHtml('<noscript>NOSCRIPT_ONLY'), '');

  // Escaped markup stays text: decoding once must not hand back markup characters.
  const escaped = reduceHtml('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  assert.match(escaped, /alert\(1\)/);
  assert.doesNotMatch(escaped, /[<>]/, 'decoded `<`/`>` are re-escaped, never tags');
  assert.equal(reduceHtml('<p>a &amp;lt; b</p>'), 'a &lt; b', 'one decode pass, never two');

  const harness = await memoryHarness();
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  await publishArtifact(harness.deps, {
    title: 'Hidden',
    html: page('<div title="a > PRICE_TAG_4411" class="x">visible prose</div><svg><text>SVG_ONLY</text>'),
    owner: 'sean',
  });
  for (const hidden of ['PRICE_TAG_4411', 'SVG_ONLY']) {
    assert.deepEqual((await searchVersions(harness.deps, { owner: 'sean', query: hidden })).matches, [], `${hidden} is not prose`);
  }

  // The reducer is linear: 64 KB of '<' with no '>' used to take ~1.5 s (4x per doubling).
  const quadratic = '<!doctype html><html><body>' + '<'.repeat(65_536);
  const started = performance.now();
  reduceHtml(quadratic);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 250, `64 KB of '<' took ${elapsed.toFixed(0)} ms; the reducer is not linear`);
});

test('a snippet is never wider than snippetChars, even when the match is the whole page', async () => {
  const adapter = createMemoryAdapter();
  const body = page('<p>' + 'word '.repeat(600_000) + '</p>');
  await adapter.store.put({
    id: 'art_5555555555555555' as never,
    title: 'Big',
    description: '',
    owner: 'sean',
    version: 1,
    versions: [{ version: 1, bytes: body.length, createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'sean' }],
    shareToken: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  await adapter.bodies.put('art_5555555555555555/1', body);

  // `word( word)+` matches the whole 2.9 MB run in one go — a single repetition, so it is allowed.
  const result = await searchVersions(
    { store: adapter.store, bodies: adapter.bodies },
    { owner: 'sean', query: 'word( word)+', mode: 'regex' },
  );
  assert.equal(result.matches.length, 1);
  assert.ok(
    result.matches[0]!.snippet.length <= SEARCH_BOUNDS.snippetChars,
    `snippet is ${result.matches[0]!.snippet.length} chars, bound is ${SEARCH_BOUNDS.snippetChars}`,
  );
  assert.ok(JSON.stringify(result).length < 10_000, 'the response is not a multi-megabyte dump');
});

test('regex mode refuses empty-matching, backreferences and nested repetition', async () => {
  const harness = await memoryHarness();
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  await publishArtifact(harness.deps, { title: 'A', html: page('<p>one</p>'), owner: 'sean' });
  await publishArtifact(harness.deps, { title: 'B', html: page('<p>two</p>'), owner: 'sean' });

  for (const pattern of ['(?:)', 'a*', '.*', '^', '$']) {
    await assert.rejects(
      searchVersions(harness.deps, { owner: 'sean', query: pattern, mode: 'regex' }),
      (error: { code: string; message: string }) => error.code === 'invalid' && /matches empty text/.test(error.message),
      `${pattern} matches every version and must be refused`,
    );
  }

  await assert.rejects(
    searchVersions(harness.deps, { owner: 'sean', query: '(a)\\1', mode: 'regex' }),
    (error: { code: string; message: string }) => error.code === 'invalid' && /Backreferences/.test(error.message),
  );

  // Catastrophic backtracking: refused before it runs, so the 26-char repro is instant instead of ~600 ms.
  const started = performance.now();
  await assert.rejects(
    searchVersions(harness.deps, { owner: 'sean', query: '(a+)+$', mode: 'regex' }),
    (error: { code: string; message: string }) => error.code === 'invalid' && /nests a repetition/.test(error.message),
  );
  assert.ok(performance.now() - started < 100, 'a pathological pattern is refused, not executed');
});

test('a version with a missing body still counts against the version bound', async () => {
  const adapter = createMemoryAdapter();
  const total = SEARCH_BOUNDS.maxVersions + 1;
  await adapter.store.put({
    id: 'art_3333333333333333' as never,
    title: 'Many',
    description: '',
    owner: 'sean',
    version: total,
    versions: Array.from({ length: total }, (_, i) => ({
      version: i + 1,
      bytes: 10,
      createdAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'sean',
    })),
    shareToken: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  let gets = 0;
  const bodies = {
    get: async () => { gets += 1; return null; },
    put: async () => {},
    removeArtifact: async () => 0,
  };
  const empty = await searchVersions({ store: adapter.store, bodies: bodies as never }, { owner: 'sean', query: 'x' });
  assert.equal(gets, SEARCH_BOUNDS.maxVersions, 'the walk stops at the version bound, not after every version');
  assert.equal(empty.scanned.versions, SEARCH_BOUNDS.maxVersions, 'every attempted version is counted');
  assert.equal(empty.scanned.truncated, true);

  // A null body between two real ones is still a version that was attempted.
  const mixed = createMemoryAdapter();
  await mixed.store.put({
    id: 'art_4444444444444444' as never,
    title: 'Mixed',
    description: '',
    owner: 'sean',
    version: 3,
    versions: [3, 2, 1].map((version) => ({ version, bytes: 10, createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'sean' })),
    shareToken: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  await mixed.bodies.put('art_4444444444444444/3', page('<p>present</p>'));
  await mixed.bodies.put('art_4444444444444444/1', page('<p>present</p>'));
  const counted = await searchVersions({ store: mixed.store, bodies: mixed.bodies }, { owner: 'sean', query: 'absent-term' });
  assert.equal(counted.scanned.versions, 3, 'v2 has no body but was still attempted');
});

test('MCP and REST agree on invalid search arguments', async () => {
  const harness = await memoryHarness();
  const tools = createArtifactTools(harness.deps, { auth: anonymousAuth('sean') });
  const handler = createApiHandler({ deps: harness.deps, auth: anonymousAuth('sean'), baseUrl: 'https://artifactkit.dev' });
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  const { meta } = await publishArtifact(harness.deps, { title: 'A', html: page('<p>alpha</p>'), owner: 'sean' });

  const mcpError = async (args: Record<string, unknown>) => {
    const result = (await tools.call('artifact_search', args)) as { isError?: boolean; content?: { text: string }[] };
    assert.equal(result.isError, true, `artifact_search accepted ${JSON.stringify(args)}`);
    return JSON.parse(result.content?.[0]?.text ?? '{}') as { error: string; message: string };
  };
  const restError = async (query: string) => {
    const response = await handler(new Request(`https://artifactkit.dev/api/artifacts/search?${query}`));
    assert.equal(response.status, 400, `${query} should be a 400`);
    return (await response.json()) as { error: string; message: string };
  };

  // Unknown mode: both refuse with the same message instead of MCP silently falling back to text.
  const mcpMode = await mcpError({ query: 'alpha', mode: 'fuzzy' });
  const restMode = await restError('q=alpha&mode=fuzzy');
  assert.equal(mcpMode.error, 'invalid');
  assert.equal(restMode.error, 'invalid');
  assert.equal(mcpMode.message, restMode.message, 'mode error messages agree');

  // Empty artifactId: REST used to drop it and widen the walk to every artifact.
  const mcpId = await mcpError({ query: 'alpha', artifactId: '' });
  const restId = await restError('q=alpha&artifactId=');
  assert.equal(mcpId.error, 'invalid');
  assert.equal(restId.error, 'invalid');
  assert.equal(mcpId.message, restId.message, 'empty artifactId is refused identically');

  // Non-string artifactId: MCP used to discard it silently and search everything.
  const mcpNumberId = await mcpError({ query: 'alpha', artifactId: 12345 });
  const restNumberId = await restError('q=alpha&artifactId=12345');
  assert.equal(mcpNumberId.error, 'invalid');
  assert.equal(restNumberId.error, 'invalid');

  // Non-number limit: MCP used to discard it silently.
  const mcpLimit = await mcpError({ query: 'alpha', limit: '2' });
  const restLimit = await restError('q=alpha&limit=abc');
  assert.equal(mcpLimit.error, 'invalid');
  assert.equal(restLimit.error, 'invalid');

  // Sanity: the valid path still agrees across surfaces.
  const viaMcp = payload<SearchResult>(await tools.call('artifact_search', { query: 'alpha', artifactId: meta.id, limit: 1 }));
  const viaRest = (await (await handler(new Request(
    `https://artifactkit.dev/api/artifacts/search?q=alpha&artifactId=${meta.id}&limit=1`,
  ))).json()) as SearchResult;
  assert.deepEqual(viaMcp, viaRest);
});
