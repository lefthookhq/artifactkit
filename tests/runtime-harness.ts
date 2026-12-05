/**
 * A real page-to-database loop with nothing mocked except the browser: the page script runs in a fake
 * window, talks to the REAL bridge, a REAL capability host and REAL providers, which call the REAL API
 * handler over a REAL (memory) store. Only `postMessage` between the two windows is simulated.
 */

import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createMemoryDirectory } from '../src/adapters/memory/directory.ts';
import { collectingEvents, nodeRuntime } from '../src/adapters/runtime/node.ts';
import { createEventService } from '../src/application/events.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { createApiHandler } from '../src/http/api.ts';
import { createCapabilityHost, type CapabilityProvider } from '../src/browser/host.ts';
import { installClaudeCompat, type ClaudeCompat } from '../src/browser/compat.ts';
import {
  createActivityWatcher,
  createDbProvider,
  createHttpProvider,
  fetchManifest,
  type ActivityWatcher,
} from '../src/browser/providers/index.ts';
import type { Deps, RuntimePorts } from '../src/application/artifacts.ts';

export const PEOPLE = [
  { id: 'u_sean', name: 'Olive Owner', email: 'olive@example.com' },
  { id: 'u_admin', name: 'Ada Admin', email: 'ada@example.com' },
  { id: 'u_contrib', name: 'Casey Contributor', email: 'casey@example.com' },
  { id: 'u_view', name: 'Vic Viewer', email: 'vic@example.com' },
  { id: 'u_guest', name: 'Gus Guest', guest: true },
];
export const TOKENS: Record<string, string> = {
  tok_sean: 'u_sean',
  tok_admin: 'u_admin',
  tok_contrib: 'u_contrib',
  tok_view: 'u_view',
  tok_guest: 'u_guest',
};

export const PAGE_HTML = '<!doctype html><html><head><title>Queue</title></head><body><h1>Application queue</h1></body></html>';

export function runtimeDeps(extraCaps: Partial<RuntimePorts> = {}) {
  const adapter = createMemoryAdapter();
  const seen = collectingEvents();
  const log = createEventService({ log: adapter.events, clock: { now: () => new Date() }, downstream: seen });
  const directory = createMemoryDirectory({ people: PEOPLE, tokens: TOKENS });
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    state: adapter.state,
    events: log,
    caps: { grants: adapter.grants, docs: adapter.docs, directory, ...extraCaps },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events: log }),
  };
  const api = createApiHandler({ deps, auth: anonymousAuth('u_sean'), baseUrl: 'https://kit.test' });
  return { deps, adapter, api, seen };
}

type Listener = (event: MessageEvent) => void;

/** The two windows. Messages are delivered on a microtask, as a browser would, never synchronously. */
export function frames(host: () => { onMessage(e: MessageEvent): void }) {
  let listeners: Listener[] = [];
  const chromeProxy = { postMessage: (message: unknown) => queueMicrotask(() => host().onMessage({ data: message, source: frameProxy } as unknown as MessageEvent)) };
  const frameProxy = { postMessage: (message: unknown) => queueMicrotask(() => listeners.forEach((fn) => fn({ data: message, source: chromeProxy } as unknown as MessageEvent))) };
  const view = {
    parent: chromeProxy,
    addEventListener: (_t: string, fn: Listener) => void (listeners = [...listeners, fn]),
    removeEventListener: (_t: string, fn: Listener) => void (listeners = listeners.filter((l) => l !== fn)),
    postMessage: () => {},
  } as unknown as Window & typeof globalThis;
  return { view, frameProxy, chromeProxy };
}

export interface Session {
  readonly view: Window & typeof globalThis;
  readonly compat: ClaudeCompat;
  readonly activity: ActivityWatcher;
  readonly host: ReturnType<typeof createCapabilityHost>;
  /** `claude.use` on this page's window, the way the page script calls it. */
  readonly claude: { use(name: string): Promise<any> };
  close(): void;
}

export interface SessionOptions {
  readonly token?: string;
  readonly shareToken?: string;
  readonly loadedVersion?: () => number;
  readonly providers?: Record<string, CapabilityProvider>;
  readonly wrap?: (name: string, provider: CapabilityProvider, activity: ActivityWatcher) => CapabilityProvider;
}

/** Open an artifact as one viewer: a fake window, the chrome around it, and the providers between. */
export async function openAs(env: ReturnType<typeof runtimeDeps>, artifactId: string, options: SessionOptions = {}): Promise<Session> {
  const headers = (): Record<string, string> => ({
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...(options.shareToken ? { 'x-artifactkit-share': options.shareToken } : {}),
  });
  const fetchLike = (async (url: string, init: RequestInit) => env.api(new Request(`https://kit.test${url}`, init))) as unknown as typeof fetch;
  const http = { artifactId, fetch: fetchLike, headers, trusted: () => ({ loadedVersion: options.loadedVersion?.() ?? 1 }) } as const;

  const activity = createActivityWatcher({
    fetchEvents: async (after) => {
      const response = await env.api(new Request(`https://kit.test/api/artifacts/${artifactId}/events?after=${after}`, { headers: headers() }));
      return (await response.json()) as { events: never[]; cursor: number };
    },
  });

  const manifest = await fetchManifest(http).catch(() => []);
  const names = manifest.map((m) => m.name);
  const providers: Record<string, CapabilityProvider> = {};
  for (const name of names) {
    const inner = createHttpProvider(name, http);
    providers[name] = name === 'db' ? createDbProvider(inner, activity) : inner;
    if (options.wrap) providers[name] = options.wrap(name, providers[name], activity);
  }
  Object.assign(providers, options.providers ?? {});

  let host!: ReturnType<typeof createCapabilityHost>;
  const wiring = frames(() => host);
  host = createCapabilityHost({ frame: () => wiring.frameProxy, providers, manifest: () => manifest });
  const compat = installClaudeCompat({ view: wiring.view, timeoutMs: 1500 });
  return {
    view: wiring.view,
    compat,
    activity,
    host,
    claude: compat.claude as unknown as Session['claude'],
    close() {
      host.dispose();
      compat.dispose();
    },
  };
}

export const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
