/**
 * The viewer-chrome helper: everything a host's viewer page does to run a served artifact's
 * capabilities, in one call.
 *
 *   const chrome = await mountCapabilities({ frame: iframe, artifactId, headers: () => ({ authorization }) });
 *   // later, when the frame goes away:
 *   chrome.dispose();
 *
 * It fetches the manifest (what THIS viewer may run), builds one HTTP provider per entry (the `db`
 * one wrapped so snapshots refresh from the activity cursor), starts that cursor poll, and routes the
 * frame's `artifactkit.cap` messages through `createCapabilityHost`. The host accepts a message only
 * from the frame it was given, so the page cannot speak for anyone else.
 *
 * Chrome-only capabilities (`downloads`, `comments`' composer, `permissions`' panel) need UI this
 * module does not own: pass them as `providers` (see `createDownloadsProvider` and friends) and they
 * replace or add to the HTTP ones. Anything left unprovided answers `not_granted` to the page, which
 * is what `claude.use` turns into `null`.
 */

import { createCapabilityHost, type CapabilityHost, type CapabilityProvider } from './host.ts';
import { createActivityWatcher, type ActivityWatcher } from './providers/activity.ts';
import { createDbProvider } from './providers/db.ts';
import { createHttpProvider, fetchManifest, type HttpProviderOptions } from './providers/http.ts';

export interface MountOptions {
  /** The iframe (or any object with a `contentWindow`) the artifact runs in. */
  readonly frame: { readonly contentWindow: { postMessage(message: unknown, targetOrigin: string): void } | null };
  readonly artifactId: string;
  /** Where the kit's API lives; default same-origin. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** Auth for the API: a bearer, or the share token for a link visitor (`x-artifactkit-share`). */
  readonly headers?: () => Record<string, string>;
  /** The version the frame loaded, so `artifact.publish` is a compare-and-set and reload-on-newer works. */
  readonly loadedVersion?: number;
  /** Called when a newer version is published; typically `() => frame.contentWindow.location.reload()`. */
  readonly onNewVersion?: (version: number) => void;
  /** Poll interval for the activity cursor. Default 2000 ms. */
  readonly pollMs?: number;
  /** Chrome-only or custom providers, by capability name; they win over the HTTP-backed ones. */
  readonly providers?: Readonly<Record<string, CapabilityProvider>>;
  /** Where to listen for the frame's messages. Default `window`. */
  readonly target?: { addEventListener(type: 'message', listener: (event: MessageEvent) => void): void; removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void };
}

export interface MountedCapabilities {
  readonly host: CapabilityHost;
  readonly activity: ActivityWatcher;
  readonly manifest: readonly { name: string; chromeOnly: boolean; config: Record<string, unknown> }[];
  dispose(): void;
}

export async function mountCapabilities(options: MountOptions): Promise<MountedCapabilities> {
  const http: HttpProviderOptions = {
    artifactId: options.artifactId,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
  };
  const request = options.fetch ?? globalThis.fetch;
  const base = `${(options.baseUrl ?? '').replace(/\/$/, '')}/api/artifacts/${encodeURIComponent(options.artifactId)}`;

  const activity = createActivityWatcher({
    fetchEvents: async (after) => {
      const response = await request(`${base}/events?after=${after}`, { headers: options.headers?.() ?? {}, credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) return { events: [], cursor: after };
      return (await response.json()) as { events: never[]; cursor: number };
    },
    intervalMs: options.pollMs ?? 2000,
    ...(options.loadedVersion === undefined ? {} : { loadedVersion: options.loadedVersion }),
    ...(options.onNewVersion ? { onNewVersion: options.onNewVersion } : {}),
  });

  const manifest = await fetchManifest(http);
  const providers: Record<string, CapabilityProvider> = {};
  for (const entry of manifest) {
    // Only `artifact` gets the chrome-supplied version: it must be the one this frame loaded, never
    // something the page sent, so it is merged over the page's arguments by the provider.
    const inner = createHttpProvider(entry.name, {
      ...http,
      ...(entry.name === 'artifact' && options.loadedVersion !== undefined ? { trusted: () => ({ loadedVersion: options.loadedVersion }) } : {}),
    });
    providers[entry.name] = entry.name === 'db' ? createDbProvider(inner, activity) : inner;
  }
  Object.assign(providers, options.providers ?? {});

  const host = createCapabilityHost({
    frame: () => options.frame.contentWindow,
    providers,
    manifest: () => manifest,
  });
  const target = options.target ?? (globalThis as unknown as NonNullable<MountOptions['target']>);
  const listener = (event: MessageEvent) => host.onMessage(event);
  target.addEventListener('message', listener);
  activity.start();

  return {
    host,
    activity,
    manifest,
    dispose() {
      target.removeEventListener('message', listener);
      activity.stop();
      host.dispose();
    },
  };
}
