import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../src/http/api.ts';
import { createApp } from '../src/http/app.ts';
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
  const api = createApiHandler({ deps, auth: bearerAuth({ tok: 'alex' }), baseUrl: 'https://kit.test' });
  const files = new Map<string, string>([['page.html', PAGE], ['frag.html', FRAGMENT], ['caps.json', '{"db":{}}']]);
  const lines: string[] = [];
  const calls: string[] = [];
  const run = async (...argv: string[]) => {
    lines.length = 0;
    await runCli(argv, {
      fetch: (async (url: string, init: RequestInit) => {
        if (new Headers(init.headers).has('authorization') && new URL(url).pathname.startsWith('/api/artifacts')) {
          assert.equal(new Headers(init.headers).get('user-agent'), 'ArtifactKit-CLI');
        }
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

test('publish names the staff view for what it is, and points at the link a reader can open', async () => {
  const { run, deps, files } = await cli();
  const out = await run('publish', 'page.html', '--title', 'T');
  const id = /^(art_\w+)\s+v1/.exec(out)?.[1];
  assert.ok(id, out);
  // The bare /v/ URL is not a link a stranger can open: it needs a host-minted view token. Say so,
  // rather than printing it as the result of the first publish.
  assert.match(out, /\/v\/art_\w+\s+\(staff view; needs a view token, 403 without one\)/);
  assert.match(out, new RegExp(`share:  artifactkit share ${id}  \\(prints a link a reader can open\\)`));

  // And prove the difference against the real app, not just in the words.
  const app = createApp({ deps, auth: bearerAuth({ tok: 'alex' }), artifactsHost: '', frameAncestors: [], baseUrl: 'https://kit.test' });
  const staffUrl = /^(https:\/\/kit\.test\/v\/\S+)/m.exec(out)![1]!;
  assert.equal((await app(new Request(staffUrl))).status, 403);
  const shareUrl = /^(https:\/\/kit\.test\/s\/\S+)/m.exec(await run('share', id))![1]!;
  const served = await app(new Request(shareUrl));
  assert.equal(served.status, 200);
  assert.equal(await served.text(), files.get('page.html'));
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
  // A passphrase goes through the same API field the MCP tool uses, and says so in the output.
  assert.match(await run('share', id, '--password', 'correct horse'), /password required/);
  assert.doesNotMatch(await run('share', id, '--no-password'), /password required/);
  assert.match(await run('unshare', id), /revoked/);
  assert.match(await run('rm', id), /deleted/);

  const h = await memoryHarness();
  const api = createApiHandler({ deps: h.deps, auth: bearerAuth({ tok: 'alex' }) });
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

test('publish --id updates without a manual version lookup and preserves title/capabilities', async () => {
  const { run, deps, calls, files } = await cli();
  const id = /^(art_\w+)/.exec(await run('publish', 'page.html', '--title', 'Keep title', '--capabilities', '{"db":{}}'))![1]!;
  files.set('changed.html', PAGE.replace('Hello', 'Changed'));
  assert.match(await run('publish', 'changed.html', '--id', id), /v2/);
  const result = await getArtifact(deps, id);
  assert.equal(result.meta.title, 'Keep title');
  assert.deepEqual(result.meta.capabilities, { db: {} });
  assert.match(result.html, /Changed/);
  assert.ok(calls.includes(`GET /api/artifacts/${id}`));
});

test('publishing uses raw tickets when advertised, and refuses an oversized file before upload', async () => {
  const { run, files, calls } = await cli();
  await run('publish', 'page.html');
  assert.ok(calls.some(call => call.startsWith('PUT /api/artifacts/new/upload/')));
  const before = calls.length;
  files.set('oversized.html', '<html>' + 'x'.repeat(512 * 1024) + '</html>');
  await assert.rejects(() => run('publish', 'oversized.html'), /limit.*524288|524288.*limit/i);
  assert.deepEqual(calls.slice(before), ['GET /api/contract']);
});

test('publish --id requires a value, and transport modes cannot contradict each other', async () => {
  const { run } = await cli();
  await assert.rejects(() => run('publish', 'page.html', '--id='), /--id.*value|--id.*artifact/i);
  await assert.rejects(() => run('publish', 'page.html', '--id', 'art_fixture', '--expected-version'), /positive integer/);
  await assert.rejects(() => run('publish', 'page.html', '--id'), /--id.*value|--id.*artifact/i);
  await assert.rejects(() => run('publish', 'page.html', '--upload', '--inline'), /--upload.*--inline|--inline.*--upload/i);
});

async function mockCli(fetch: typeof globalThis.fetch, argv: string[] = ['publish', 'page.html']) {
  return runCli(argv, { fetch, env: { ARTIFACTKIT_URL: 'https://kit.test', ARTIFACTKIT_TOKEN: 'private-bearer' }, readFile: async () => PAGE, writeFile: async () => {}, log: () => {} });
}
const reply = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

test('older hosts without discovery retain inline publishing; --inline overrides advertised tickets', async () => {
  for (const inline of [false, true]) {
    const calls: string[] = [];
    await mockCli((async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname; calls.push(`${init.method} ${path}`);
      if (path === '/api/contract') return inline ? reply({ limits: { maxBytes: 524288 }, uploadTickets: true }) : reply({}, 404);
      assert.equal(init.method, 'POST'); assert.equal(path, '/api/artifacts');
      assert.equal(JSON.parse(String(init.body)).html, PAGE);
      return reply({ id: 'art_fixture', version: 1, url: 'https://kit.test/v/art_fixture' });
    }) as unknown as typeof fetch, ['publish', 'page.html', ...(inline ? ['--inline'] : [])]);
    assert.deepEqual(calls, ['GET /api/contract', 'POST /api/artifacts']);
  }
});

test('discovery auth failures, malformed contracts and unsafe tickets never send the page', async () => {
  for (const mode of ['auth', 'malformed', 'ticket']) {
    let writes = 0;
    await assert.rejects(() => mockCli((async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/api/contract') return mode === 'auth' ? reply({ message: 'Unauthorized' }, 401) : reply(mode === 'malformed' ? {} : { limits: { maxBytes: 524288 }, uploadTickets: true });
      assert.equal(path, '/api/uploads'); writes++;
      return reply({ url: 'https://elsewhere.invalid/api/artifacts/new/upload/credential', maxBytes: 524288 });
    }) as unknown as typeof fetch), /401|invalid publishing contract|unexpected upload destination/);
    assert.equal(writes, mode === 'ticket' ? 1 : 0);
  }
});

test('automatic version lookup remains compare-and-set: a race is refused with no upload retry', async () => {
  const calls: string[] = [];
  await assert.rejects(() => mockCli((async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname; calls.push(`${init.method} ${path}`);
    assert.equal(init.redirect, 'error');
    if (path === '/api/artifacts/art_fixture') return reply({ version: 3 });
    if (path === '/api/contract') return reply({ limits: { maxBytes: 524288 }, uploadTickets: true });
    if (path === '/api/uploads') {
      assert.equal(JSON.parse(String(init.body)).expectedVersion, 3);
      return reply({ url: 'https://kit.test/api/artifacts/art_fixture/upload/credential', maxBytes: 524288 });
    }
    assert.equal(init.method, 'PUT'); assert.equal(new Headers(init.headers).has('user-agent'), false); assert.equal(new Headers(init.headers).has('authorization'), false);
    return reply({ message: 'The artifact changed' }, 409);
  }) as unknown as typeof fetch, ['publish', 'page.html', '--id', 'art_fixture']), /409.*changed[\s\S]*Re-read/);
  assert.deepEqual(calls, ['GET /api/artifacts/art_fixture', 'GET /api/contract', 'POST /api/uploads', 'PUT /api/artifacts/art_fixture/upload/credential']);
});

test('the executable rejects invalid UTF-8 before contacting a host', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'artifactkit-cli-encoding-'));
  try {
    const file = join(dir, 'invalid.html'); writeFileSync(file, Buffer.from([0xc3, 0x28]));
    const result = spawnSync(process.execPath, ['--import', 'tsx', resolve('src/cli/index.ts'), 'publish', file, '--url', 'http://127.0.0.1:1'], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1); assert.match(result.stderr, /not valid UTF-8/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
