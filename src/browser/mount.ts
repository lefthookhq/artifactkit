/**
 * The viewer-chrome helper: everything a host's viewer page does to run a served artifact's
 * capabilities, in one call.
 *
 *   const chrome = await mountCapabilities({ frame: iframe, artifactId, headers: () => ({ authorization }) });
 *   // later, when the frame goes away:
 *   chrome.dispose();
 *
 * It fetches the manifest (what THIS viewer may run), builds one provider per entry, starts the
 * activity cursor poll (`GET …/cap/events`, authenticated like every capability call, so a directory
 * or share-link viewer is not refused by the API's own policy), and routes the frame's
 * `artifactkit.cap` messages through `createCapabilityHost`. The host accepts a message only from the
 * frame it was given, so the page cannot speak for anyone else.
 *
 * A raw HTTP proxy is right for plain JSON capabilities only. The others get the provider that makes
 * them work: `db` (snapshots refresh from the poll), `assets` (bytes become base64), `mcp` and `room`
 * (call cache, watches, long-poll streams). `files` passes through except `download`, which needs the
 * viewer's confirmation and device and so is refused (`unavailable`) unless the chrome supplies a files
 * provider. Capabilities that exist only in the chrome (`downloads`, `dictation`) and the ones that
 * spend something on the viewer's behalf (`sample`, which needs a consent) are advertised ONLY when the
 * chrome passed a provider for them in `providers`; otherwise they are left out of the manifest too, so
 * `claude.use` returns null instead of a namespace whose every call fails. `sample` takes its consent
 * from a supplied `permissions` provider.
 *
 * The `comments` composer and the `permissions` panel are UI this module does not own: pass those as
 * `providers` (`createCommentsProvider`, `createPermissionsProvider`) and they replace the HTTP ones.
 * A supplied provider is registered only for a capability the server's manifest lists for this viewer.
 * Without them the page still reads, writes and resolves comments, and the composer calls fail.
 */

import { createCapabilityHost, type CapabilityHost, type CapabilityProvider } from './host.ts';
import { createActivityWatcher, ActivityPollError, type ActivityError, type ActivityWatcher } from './providers/activity.ts';
import { createAssetsProvider } from './providers/assets.ts';
import { consentFromPermissions } from './providers/consent.ts';
import { createDbProvider } from './providers/db.ts';
import { createHttpProvider, fetchManifest, type HttpProviderOptions } from './providers/http.ts';
import { createMcpProvider } from './providers/mcp.ts';
import { createRoomProvider } from './providers/room.ts';
import { createSampleProvider } from './providers/sample.ts';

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
  /** Poll interval for the activity cursor while the page is visible; a hidden page does not poll. Default 2000 ms. */
  readonly pollMs?: number;
  /** The activity poll was refused or failed (once per failing streak). `auth` is true for 401/403: sign-in lapsed or access was removed. */
  readonly onActivityError?: (error: ActivityError) => void;
  /** The poll works again after a failing streak. */
  readonly onActivityRecovered?: () => void;
  /** Chrome-only or custom providers, by capability name; they win over the HTTP-backed ones. */
  readonly providers?: Readonly<Record<string, CapabilityProvider>>;
  /** Where to listen for the frame's messages. Default `window`. */
  readonly target?: { addEventListener(type: 'message', listener: (event: MessageEvent) => void): void; removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void };
}

export interface MountedCapabilities {
  readonly host: CapabilityHost;
  readonly activity: ActivityWatcher;
  readonly manifest: readonly { name: string; chromeOnly: boolean; live?: boolean; config: Record<string, unknown> }[];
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
      const response = await request(`${base}/cap/events?after=${after}`, { headers: options.headers?.() ?? {}, credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
        throw new ActivityPollError(
          response.status,
          typeof body.error === 'string' ? body.error : 'unavailable',
          typeof body.message === 'string' ? body.message : `The activity poll failed (${response.status})`,
        );
      }
      return (await response.json()) as { events: never[]; cursor: number };
    },
    intervalMs: options.pollMs ?? 2000,
    ...(options.loadedVersion === undefined ? {} : { loadedVersion: options.loadedVersion }),
    ...(options.onNewVersion ? { onNewVersion: options.onNewVersion } : {}),
    ...(options.onActivityError ? { onError: options.onActivityError } : {}),
    ...(options.onActivityRecovered ? { onRecovered: options.onActivityRecovered } : {}),
  });

  const supplied = options.providers ?? {};
  const unavailable = (what: string) => Object.assign(new Error(`${what} needs the viewer's own UI, which this viewer did not provide`), { code: 'unavailable' });
  const serverManifest = await fetchManifest(http);
  const manifest: typeof serverManifest = [];
  const providers: Record<string, CapabilityProvider> = {};
  for (const entry of serverManifest) {
    // `artifact` always carries the version THIS frame loaded, as the chrome knows it. When the chrome
    // does not know one, the key is still overridden (to nothing), so the page cannot choose the
    // compare-and-set version for its own publish.
    const inner = createHttpProvider(entry.name, {
      ...http,
      ...(entry.name === 'artifact' ? { trusted: () => ({ loadedVersion: options.loadedVersion }) } : {}),
    });
    let provider: CapabilityProvider | null;
    switch (entry.name) {
      case 'db':
        provider = createDbProvider(inner, activity);
        break;
      case 'assets':
        provider = createAssetsProvider(inner);
        break;
      case 'mcp':
        provider = createMcpProvider(inner);
        break;
      case 'room':
        provider = createRoomProvider(inner);
        break;
      case 'files':
        // list and read are plain; a download is the viewer's to confirm and save.
        provider = { call: (op, args) => (op === 'download' ? Promise.reject(unavailable('Saving a file')) : inner.call(op, args)) };
        break;
      case 'sample': {
        // Consent is asked through the supplied permissions provider, which counts only when the server lists it.
        const permissions = serverManifest.some((e) => e.name === 'permissions') ? supplied.permissions : undefined;
        provider = permissions ? createSampleProvider(inner, { consent: consentFromPermissions(permissions, 'sample') }) : null;
        break;
      }
      default:
        // Chrome-only entries have no server to proxy to: a caller-supplied provider or nothing.
        provider = entry.chromeOnly ? null : inner;
    }
    if (provider) {
      providers[entry.name] = provider;
      manifest.push(entry);
    }
  }
  // What the chrome supplied wins over the HTTP-backed provider, but ONLY for a name the server's
  // manifest permits this viewer. A provider the chrome hands every viewer (dictation, downloads, ...)
  // is not a grant: the server decides who may use what, and a name it left out stays unregistered,
  // so a raw message for it finds nothing to call. (The host enforces the same manifest on its own.)
  for (const [name, provider] of Object.entries(supplied)) {
    const entry = serverManifest.find((e) => e.name === name);
    if (!entry) continue;
    providers[name] = provider;
    if (!manifest.some((e) => e.name === name)) manifest.push(entry);
  }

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
