/**
 * The HTTP comment adapter against a fake of the owning app's routes. The point is the contract
 * between two deployments: ThreadView unwrapping, the four documented calls, `putThread` expressed
 * as create/reply/PATCH, and a loud failure when the token is wrong.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHttpCommentStore, HttpCommentStoreError } from '../src/adapters/http/index.ts';
import type { ThreadId, ThreadState } from '../src/domain/comment/thread.ts';

const asId = (value: string) => value as ThreadId;

function state(
  id: string,
  overrides: {
    artifactId?: string;
    status?: 'open' | 'resolved';
    bodies?: string[];
    anchor?: { anchorId: string | null; anchorText: string | null; version: number };
  } = {},
): ThreadState {
  const bodies = overrides.bodies ?? ['First note'];
  const threadId = asId(id);
  const createdAt = '2026-01-01T00:00:00.000Z';
  return {
    id: threadId,
    artifactId: overrides.artifactId ?? 'art_1',
    anchor: overrides.anchor ?? { anchorId: 'h2:aaa:1', anchorText: 'What changes', version: 1 },
    status: overrides.status ?? 'open',
    comments: bodies.map((body, index) => ({
      id: `${id}_c${index + 1}`,
      authorId: 'u1',
      authorName: 'Sean',
      body,
      origin: null,
      createdAt,
    })),
    createdAt,
    resolvedAt: overrides.status === 'resolved' ? '2026-01-02T00:00:00.000Z' : null,
  };
}

interface Call {
  readonly method: string;
  readonly url: URL;
  readonly body: Record<string, unknown> | undefined;
  readonly headers: Headers;
}

function fakeApi(seed: readonly ThreadState[], failure?: { status: number; text: string }) {
  const threads = new Map(seed.map((thread) => [thread.id as string, structuredClone(thread)]));
  const calls: Call[] = [];
  let created = 0;

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method, url, body, headers: new Headers(init.headers) });

    if (failure) return new Response(failure.text, { status: failure.status });

    const list = /^\/api\/artifacts\/([^/]+)\/comments$/.exec(url.pathname);
    if (list?.[1]) {
      const artifactId = decodeURIComponent(list[1]);
      if (method === 'GET') {
        return json({
          threads: [...threads.values()]
            .filter((thread) => thread.artifactId === artifactId)
            .map((thread) => ({ thread, binding: { status: 'document' } })),
        });
      }
      if (method === 'POST') {
        created += 1;
        const id = asId(`thr_${String(created).padStart(16, '0')}`);
        const thread: ThreadState = {
          id,
          artifactId,
          anchor: {
            anchorId: typeof body?.anchorId === 'string' ? body.anchorId : null,
            anchorText: typeof body?.anchorText === 'string' ? body.anchorText : null,
            version: Number(body?.version ?? 1),
          },
          status: 'open',
          comments: [
            {
              id: `${id}_c1`,
              authorId: 'server-principal',
              authorName: 'server-principal',
              body: String(body?.body),
              origin: (body?.origin as ThreadState['comments'][number]['origin'] | undefined) ?? null,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          createdAt: '2026-01-01T00:00:00.000Z',
          resolvedAt: null,
        };
        threads.set(id, thread);
        return json(thread, 201);
      }
    }

    const reply = /^\/api\/comments\/([^/]+)\/replies$/.exec(url.pathname);
    if (reply?.[1] && method === 'POST') {
      const current = threads.get(decodeURIComponent(reply[1]));
      if (!current) return json({ error: 'not_found' }, 404);
      if (current.status === 'resolved') return new Response('This thread is resolved; reopen it before replying', { status: 409 });
      const next: ThreadState = {
        ...current,
        comments: [
          ...current.comments,
          {
            id: `${current.id}_c${current.comments.length + 1}`,
            authorId: 'server-principal',
            authorName: 'server-principal',
            body: String(body?.body),
            origin: (body?.origin as ThreadState['comments'][number]['origin'] | undefined) ?? null,
            createdAt: '2026-01-01T00:00:01.000Z',
          },
        ],
      };
      threads.set(current.id, next);
      return json(next, 201);
    }

    const patch = /^\/api\/comments\/([^/]+)$/.exec(url.pathname);
    if (patch?.[1] && method === 'PATCH') {
      const current = threads.get(decodeURIComponent(patch[1]));
      if (!current) return json({ error: 'not_found' }, 404);
      const status = body?.status === 'resolved' ? 'resolved' : 'open';
      const next: ThreadState = {
        ...current,
        status,
        resolvedAt: status === 'resolved' ? '2026-01-02T00:00:00.000Z' : null,
      };
      threads.set(current.id, next);
      return json(next);
    }

    return new Response('No route', { status: 404 });
  };

  return { fetch, calls, threads };
}

const options = (fetch: typeof globalThis.fetch) => ({
  baseUrl: 'https://artifacts.example.com/',
  fetch,
  headers: { authorization: 'Bearer test-token' },
});

test('listThreads unwraps ThreadView objects and sends the caller’s headers', async () => {
  const api = fakeApi([state('thr_aaaaaaaaaaaaaaaa'), state('thr_bbbbbbbbbbbbbbbb'), state('thr_cccccccccccccccc', { artifactId: 'art_2' })]);
  const store = createHttpCommentStore(options(api.fetch));

  const threads = await store.listThreads('art_1');

  assert.equal(threads.length, 2);
  assert.equal(threads[0]?.id, 'thr_aaaaaaaaaaaaaaaa');
  assert.equal(threads[0]?.comments[0]?.body, 'First note');
  assert.equal('thread' in (threads[0] as object), false);
  assert.equal(api.calls[0]?.url.pathname, '/api/artifacts/art_1/comments');
  assert.equal(api.calls[0]?.headers.get('authorization'), 'Bearer test-token');
});

test('listThreads passes anchors as the documented JSON query when asked', async () => {
  const api = fakeApi([]);
  const store = createHttpCommentStore(options(api.fetch));
  const anchors = [{ id: 'h2:aaa:1', kind: 'h2', text: 'What changes' }];

  await store.listThreads('art_1', { anchors });

  assert.equal(api.calls[0]?.url.searchParams.get('anchors'), JSON.stringify(anchors));
});

test('putThread opens an unknown thread with its first comment, then follows the app’s thread id', async () => {
  const api = fakeApi([]);
  const store = createHttpCommentStore(options(api.fetch));
  const incoming = state('thr_dddddddddddddddd', { bodies: ['Can we lead with the timeline?'] });

  await store.putThread(incoming);

  assert.deepEqual(
    api.calls.map((call) => call.method),
    ['GET', 'POST'],
  );
  assert.deepEqual(api.calls[1]?.body, {
    body: 'Can we lead with the timeline?',
    anchorId: 'h2:aaa:1',
    anchorText: 'What changes',
    version: 1,
  });

  // The app assigns the id; the adapter remembers the caller's id → the app's id for this instance.
  const read = await store.getThread(incoming.id);
  assert.equal(read?.id, 'thr_0000000000000001');
  assert.equal(api.calls.at(-1)?.method, 'GET');
});

test('putThread appends only the missing replies, in order', async () => {
  const existing = state('thr_aaaaaaaaaaaaaaaa', { bodies: ['First note'] });
  const api = fakeApi([existing]);
  const store = createHttpCommentStore(options(api.fetch));

  await store.putThread(state('thr_aaaaaaaaaaaaaaaa', { bodies: ['First note', 'Agreed', 'One more'] }));

  const writes = api.calls.filter((call) => call.method !== 'GET');
  assert.deepEqual(
    writes.map((call) => [call.method, call.url.pathname, call.body]),
    [
      ['POST', '/api/comments/thr_aaaaaaaaaaaaaaaa/replies', { body: 'Agreed' }],
      ['POST', '/api/comments/thr_aaaaaaaaaaaaaaaa/replies', { body: 'One more' }],
    ],
  );
  assert.equal(api.threads.get('thr_aaaaaaaaaaaaaaaa')?.comments.length, 3);
});

test('putThread resolves with PATCH and never posts a reply for the status change', async () => {
  const api = fakeApi([state('thr_aaaaaaaaaaaaaaaa', { bodies: ['First note'] })]);
  const store = createHttpCommentStore(options(api.fetch));

  await store.putThread(state('thr_aaaaaaaaaaaaaaaa', { bodies: ['First note'], status: 'resolved' }));

  assert.deepEqual(
    api.calls.filter((call) => call.method !== 'GET').map((call) => [call.method, call.url.pathname, call.body]),
    [['PATCH', '/api/comments/thr_aaaaaaaaaaaaaaaa', { status: 'resolved' }]],
  );
});

test('putThread is a no-op when the app already holds the same state', async () => {
  const current = state('thr_aaaaaaaaaaaaaaaa', { bodies: ['First note'] });
  const api = fakeApi([current]);
  const store = createHttpCommentStore(options(api.fetch));

  await store.putThread(current);

  assert.deepEqual(
    api.calls.map((call) => call.method),
    ['GET'],
  );
});

test('an auth failure throws with the status and the server’s text instead of an empty list', async () => {
  const api = fakeApi([], { status: 401, text: 'unauthorized: token expired' });
  const store = createHttpCommentStore(options(api.fetch));

  await assert.rejects(
    () => store.listThreads('art_1'),
    (error: unknown) => {
      assert.ok(error instanceof HttpCommentStoreError);
      assert.equal(error.status, 401);
      assert.match(error.body, /token expired/);
      assert.match(error.message, /401/);
      return true;
    },
  );

  await assert.rejects(() => store.putThread(state('thr_aaaaaaaaaaaaaaaa')), /401.*token expired/s);
});

test('malformed JSON throws rather than returning a partial list', async () => {
  const store = createHttpCommentStore({
    baseUrl: 'https://artifacts.example.com',
    fetch: async () => new Response('not json', { status: 200 }),
  });

  await assert.rejects(() => store.listThreads('art_1'), SyntaxError);
});

// ── ADR 0010: declared origin ─────────────────────────────────────────────────

const AGENT = { kind: 'agent', agent: 'Claude Fable 5.2', client: 'Claude Code', session: 'sess_1', context: 'Review pass' } as const;

test('origin goes over on create and reply only when present, and reads back unchanged', async () => {
  const api = fakeApi([]);
  const store = createHttpCommentStore(options(api.fetch));
  const incoming = state('thr_eeeeeeeeeeeeeeee', { bodies: ['Agent opening', 'Human reply', 'Agent reply'] });
  const withOrigins: ThreadState = {
    ...incoming,
    comments: incoming.comments.map((comment, index) => (index === 1 ? comment : { ...comment, origin: AGENT })),
  };

  await store.putThread(withOrigins);

  const writes = api.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(writes[0]?.body?.origin, AGENT);
  assert.equal('origin' in (writes[1]?.body ?? {}), false, 'a human reply sends no origin key at all');
  assert.deepEqual(writes[2]?.body?.origin, AGENT);

  const read = (await store.listThreads('art_1'))[0];
  assert.deepEqual(read?.comments.map((comment) => comment.origin), [AGENT, null, AGENT]);
});

test('a list answered by an owning app that predates origins reads as null, not undefined', async () => {
  const legacy = state('thr_ffffffffffffffff');
  const stripped = { ...legacy, comments: legacy.comments.map(({ origin: _origin, ...rest }) => rest) } as unknown as ThreadState;
  const store = createHttpCommentStore(options(fakeApi([stripped]).fetch));
  assert.equal((await store.listThreads('art_1'))[0]?.comments[0]?.origin, null);
});
