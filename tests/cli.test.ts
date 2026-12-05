import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../src/http/api.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { createMemoryTicketLedger } from '../src/adapters/memory/tickets.ts';
import { getArtifact } from '../src/application/artifacts.ts';
import { normalizeFragment } from '../src/domain/policy/fragment.ts';
import { runCli, CliError } from '../src/cli/run.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const FRAGMENT = '<title>Queue</title><style>b{}</style><h1>Hi</h1><script>var a = 1</script>';

/** The CLI against the REAL handler, in process: its `fetch` is the handler, its files are a map. */
async function cli() {
  const h = await memoryHarness();
  const deps = { ...h.deps, caps: { ...h.deps.caps, tickets: createMemoryTicketLedger() } };
  const api = createApiHandler({ deps, auth: bearerAuth({ tok: 'sean' }), baseUrl: 'https://kit.test' });
  const files = new Map<string, string>([['page.html', PAGE], ['frag.html', FRAGMENT], ['caps.json', '{"db":{}}']]);
  const lines: string[] = [];
  const calls: string[] = [];
  const run = async (...argv: string[]) => {
    lines.length = 0;
    await runCli(argv, {
      fetch: (async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${new URL(url).pathname}`);
        return api(new Request(url, init));
      }) as unknown as typeof fetch,
      env: { ARTIFACTKIT_URL: 'https://kit.test', ARTIFACTKIT_TOKEN: 'tok' },
      readFile: async (p) => {
        const text = files.get(p);
        if (text === undefined) throw new Error(`ENOENT ${p}`);
        return text;
      },
      writeFile: async (p, t) => void files.set(p, t),
      log: (t) => void lines.push(t),
    });
    return lines.join('\n');
  };
  return { run, files, deps, calls, lines };
}

test('publish: a complete page, title defaulted from the file name', async () => {
  const { run, deps } = await cli();
  const out = await run('publish', 'page.html');
  const id = /^(art_\w+)\s+v1/.exec(out)?.[1];
  assert.ok(id, out);
  assert.equal((await getArtifact(deps, id)).meta.title, 'page');
});

test('publish --normalize wraps a fragment, even when the flag sits before the file name', async () => {
  const { run, deps } = await cli();
  const out = await run('publish', '--normalize', 'frag.html', '--title', 'Queue', '--capabilities', '{"db":{},"user":{"scopes":["profile"]}}', '--contract', 'claude-0.2.75');
  const id = /^(art_\w+)/.exec(out)![1]!;
  const read = await getArtifact(deps, id);
  assert.equal(read.html, normalizeFragment(FRAGMENT));
  assert.deepEqual(Object.keys(read.meta.capabilities ?? {}).sort(), ['db', 'user']);
  assert.equal(read.meta.contract, 'claude-0.2.75');
});

test('publish without --normalize refuses a fragment and the message says what to do', async () => {
  const { run } = await cli();
  await assert.rejects(() => run('publish', 'frag.html', '--title', 'Q'), (e: Error) => e instanceof CliError && /add --normalize/.test(e.message) && /^400/.test(e.message));
});

test('--capabilities-file, bad JSON, non-object, and both-at-once are refused in words', async () => {
  const { run, deps } = await cli();
  const out = await run('publish', 'page.html', '--title', 'T', '--capabilities-file', 'caps.json');
  assert.deepEqual(Object.keys((await getArtifact(deps, /^(art_\w+)/.exec(out)![1]!)).meta.capabilities ?? {}), ['db']);
  await assert.rejects(() => run('publish', 'page.html', '--capabilities', '{nope'), /not valid JSON/);
  await assert.rejects(() => run('publish', 'page.html', '--capabilities', '[1]'), /must be a JSON object/);
  await assert.rejects(() => run('publish', 'page.html', '--capabilities', '{}', '--capabilities-file', 'caps.json'), /not both/);
  await assert.rejects(() => run('publish', 'page.html', '--capabilities', '{"nope":{}}'), /nope/);
});

test('update: version guard, normalize, and capability carry-forward vs clear', async () => {
  const { run, deps } = await cli();
  const id = /^(art_\w+)/.exec(await run('publish', 'page.html', '--title', 'T', '--capabilities', '{"db":{}}'))![1]!;

  assert.match(await run('update', id, 'frag.html', '--expected-version', '1', '--normalize'), /v2/);
  const v2 = await getArtifact(deps, id);
  assert.equal(v2.html, normalizeFragment(FRAGMENT));
  assert.deepEqual(Object.keys(v2.meta.capabilities ?? {}), ['db'], 'omitted capabilities carry forward');

  await assert.rejects(() => run('update', id, 'page.html', '--expected-version', '1'), (e: Error) => /^409/.test(e.message) && /Re-read/.test(e.message));
  await assert.rejects(() => run('update', id, 'page.html'), /--expected-version/);

  await run('update', id, 'page.html', '--expected-version', '2', '--capabilities', '{}', '--title', 'Renamed');
  const v3 = await getArtifact(deps, id);
  assert.deepEqual(v3.meta.capabilities ?? {}, {});
  assert.equal(v3.meta.title, 'Renamed');
});

test('get prints the page, --out writes it, --version reads an old one; list shows ids', async () => {
  const { run, files } = await cli();
  const id = /^(art_\w+)/.exec(await run('publish', 'page.html', '--title', 'T'))![1]!;
  await run('update', id, 'frag.html', '--expected-version', '1', '--normalize');
  assert.equal(await run('get', id, '--version', '1'), PAGE);
  assert.match(await run('get', id, '--out', 'out.html'), /wrote out\.html \(T, v2\)/);
  assert.equal(files.get('out.html'), normalizeFragment(FRAGMENT));
  assert.match(await run('list'), new RegExp(`${id}  v2  T`));
  assert.equal(JSON.parse(await run('list', '--json')).artifacts.length, 1);
});

test('--upload sends the page through the ticket flow: mint, then PUT with no bearer', async () => {
  const { run, deps, calls } = await cli();
  const out = await run('publish', 'frag.html', '--title', 'Big', '--normalize', '--upload');
  const id = /^(art_\w+)/.exec(out)![1]!;
  assert.deepEqual(calls.slice(-2).map((c) => c.split('/upload/')[0]), ['POST /api/uploads', `PUT /api/artifacts/new`]);
  assert.equal((await getArtifact(deps, id)).html, normalizeFragment(FRAGMENT));

  await run('update', id, 'page.html', '--expected-version', '1', '--upload');
  assert.equal((await getArtifact(deps, id)).html, PAGE);
  assert.equal((await getArtifact(deps, id)).meta.version, 2);
});

test('edit, share, unshare and rm still work, and a missing token is a clear 403/401 hint', async () => {
  const { run } = await cli();
  const id = /^(art_\w+)/.exec(await run('publish', 'page.html', '--title', 'T'))![1]!;
  assert.match(await run('edit', id, '--expected', '1', '--replace', 'Hello=Howdy'), /v2/);
  assert.match(await run('share', id), /\/s\//);
  assert.match(await run('share', id, '--rotate'), /\/s\//);
  assert.match(await run('unshare', id), /revoked/);
  assert.match(await run('rm', id), /deleted/);

  const h = await memoryHarness();
  const api = createApiHandler({ deps: h.deps, auth: bearerAuth({ tok: 'sean' }) });
  await assert.rejects(
    () => runCli(['list'], { fetch: ((u: string, i: RequestInit) => api(new Request(u, i))) as unknown as typeof fetch, env: { ARTIFACTKIT_URL: 'https://kit.test' }, readFile: async () => '', writeFile: async () => {}, log: () => {} }),
    /Set ARTIFACTKIT_TOKEN/,
  );
});

test('unknown commands and missing arguments fail with a usage message', async () => {
  const { run } = await cli();
  await assert.rejects(() => run('frobnicate'), /Unknown command/);
  await assert.rejects(() => run('publish'), /needs a file/);
  await assert.rejects(() => run('update', 'art_x'), /needs an id and a file/);
  assert.match(await run('help'), /--normalize/);
});
