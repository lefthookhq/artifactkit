import type { ThreadView } from '../application/comments.ts';

export interface NewComment {
  version: number;
  anchorId: string | null;
  anchorText: string | null;
  body: string;
}
export interface CommentClient {
  list(): Promise<readonly ThreadView[]>;
  create(input: NewComment): Promise<unknown>;
  reply(threadId: string, body: string): Promise<unknown>;
  setStatus(threadId: string, status: 'open' | 'resolved'): Promise<unknown>;
  /** Optional invalidation subscription; persistence and authorization stay on the host. */
  subscribe?: (refresh: () => void) => () => void;
}
/** Uses the host's existing authentication. Never install this client in the artifact frame. */
export function createCommentClient(options: { artifactId: string; baseUrl?: string; fetch?: typeof fetch; live?: boolean }): CommentClient {
  const request = options.fetch ?? globalThis.fetch;
  const base = (options.baseUrl ?? '').replace(/\/$/, '');
  const artifact = `${base}/api/artifacts/${encodeURIComponent(options.artifactId)}/comments`;
  const call = async (url: string, method = 'GET', data?: unknown) => {
    const response = await request(url, {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const result = await response.json() as { message?: string; threads?: ThreadView[] };
    if (!response.ok) throw new Error(result.message ?? `Comment request failed (${response.status})`);
    return result;
  };
  const subscribe = (refresh: () => void) => {
    const controller = new AbortController();
    let active = true;
    void (async () => {
      let cursor = 0;
      while (active) {
        try {
          const response = await request(`${base}/api/artifacts/${encodeURIComponent(options.artifactId)}/events?after=${cursor}&wait=25`, {
            credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
          });
          // Hosts without an event service still have a fully working manual Refresh control.
          if (!response.ok) break;
          const page = await response.json() as { cursor: number; events: { event?: { type?: string } }[] };
          if (!active || !Number.isSafeInteger(page.cursor) || page.cursor < cursor || !Array.isArray(page.events)) break;
          cursor = page.cursor;
          if (page.events.some(row => row.event?.type?.startsWith('comment.'))) refresh();
          // A host may return immediately instead of long-polling. Bound idle request rate.
          await new Promise<void>(resolve => {
            const done = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve(); };
            const timer = setTimeout(done, 1000);
            controller.signal.addEventListener('abort', done, { once: true });
          });
        } catch { break; }
      }
    })();
    return () => { active = false; controller.abort(); };
  };
  return {
    ...(options.live ? { subscribe } : {}),
    async list() { return (await call(artifact)).threads ?? []; },
    create: input => call(artifact, 'POST', input),
    reply: (id, body) => call(`${base}/api/comments/${encodeURIComponent(id)}/replies`, 'POST', { body }),
    setStatus: (id, status) => call(`${base}/api/comments/${encodeURIComponent(id)}`, 'PATCH', { status }),
  };
}
