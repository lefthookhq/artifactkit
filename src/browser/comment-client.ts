import type { ThreadView } from '../application/comments.ts';
import type { SuggestionPreview } from '../application/suggestions.ts';
import type { SuggestionClient } from './comment-suggestions.ts';
import { ActivityPollError, createActivityWatcher, type ActivityRecord } from './providers/activity.ts';

export class CommentRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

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
  /** Optional: suggested edits (ADR 0016). The viewer offers them only when its own `suggestions` option also says so. */
  suggestions?: SuggestionClient;
  /** Optional invalidation subscription; persistence and authorization stay on the host. */
  subscribe?: (refresh: () => void) => () => void;
}
/** Uses the host's existing authentication. Never install this client in the artifact frame. */
export function createCommentClient(options: { artifactId: string; baseUrl?: string; fetch?: typeof fetch; live?: boolean }): CommentClient {
  const request = options.fetch ?? globalThis.fetch;
  const base = (options.baseUrl ?? '').replace(/\/$/, '');
  const artifact = `${base}/api/artifacts/${encodeURIComponent(options.artifactId)}/comments`;
  const suggestions = `${base}/api/artifacts/${encodeURIComponent(options.artifactId)}/suggestions`;
  const call = async (url: string, method = 'GET', data?: unknown) => {
    const response = await request(url, {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const result = await response.json() as { message?: string; threads?: ThreadView[] };
    if (!response.ok) throw new CommentRequestError(response.status, result.message ?? `Comment request failed (${response.status})`);
    return result;
  };
  const subscribe = (refresh: () => void) => {
    const controller = new AbortController();
    const activity = createActivityWatcher({
      fetchEvents: async (after) => {
        const response = await request(`${base}/api/artifacts/${encodeURIComponent(options.artifactId)}/events?after=${after}`, {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok) throw new ActivityPollError(response.status, 'activity_unavailable', 'Could not read comment activity');
        const page = await response.json() as { events: ActivityRecord[]; cursor: number };
        if (!Array.isArray(page.events) || !Number.isSafeInteger(page.cursor) || page.cursor < after) throw new Error('Invalid activity cursor');
        if (!controller.signal.aborted && page.events.some(row => row.event.type.startsWith('comment.'))) refresh();
        return page;
      },
      onError: (reason) => {
        if (controller.signal.aborted) return;
        if (reason.auth || reason.status === 404) refresh();
        if (reason.status === 501) activity.stop(); // No cursor on this host. Manual refresh stays available.
      },
    });
    activity.start();
    void activity.tick();
    return () => { activity.stop(); controller.abort(); };
  };
  return {
    ...(options.live === false ? {} : { subscribe }),
    async list() { return (await call(artifact)).threads ?? []; },
    create: input => call(artifact, 'POST', input),
    reply: (id, body) => call(`${base}/api/comments/${encodeURIComponent(id)}/replies`, 'POST', { body }),
    setStatus: (id, status) => call(`${base}/api/comments/${encodeURIComponent(id)}`, 'PATCH', { status }),
    suggestions: {
      block: ({ version, anchorId }) => call(`${suggestions}/block?version=${version}&anchorId=${encodeURIComponent(anchorId)}`) as Promise<unknown> as ReturnType<SuggestionClient['block']>,
      propose: ({ version, anchorId, text, body }) => call(suggestions, 'POST', { baseVersion: version, body, replace: { anchorId, text } }),
      preview: id => call(`${suggestions}/${encodeURIComponent(id)}?against=current`) as Promise<unknown> as Promise<SuggestionPreview>,
      accept: (id, expectedVersion) => call(`${suggestions}/${encodeURIComponent(id)}/accept`, 'POST', { expectedVersion }),
      reject: (id, reason) => call(`${suggestions}/${encodeURIComponent(id)}/reject`, 'POST', reason === null ? {} : { reason }),
      withdraw: id => call(`${suggestions}/${encodeURIComponent(id)}/withdraw`, 'POST', {}),
    },
  };
}
