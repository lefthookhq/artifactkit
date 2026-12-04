/**
 * The demo's viewer chrome, as browser code: frames the artifact, wires the capability host to the
 * HTTP providers and polls the activity cursor. This is the ~40 lines an embedder writes; everything it
 * calls is a public export.
 */

import { createCapabilityHost, type CapabilityProvider } from '../src/browser/host.ts';
import { createActivityWatcher, createDbProvider, createHttpProvider, fetchManifest } from '../src/browser/providers/index.ts';

export async function mount(options: { artifactId: string; token: string; frame: HTMLIFrameElement }): Promise<void> {
  const http = { artifactId: options.artifactId, headers: () => ({ authorization: `Bearer ${options.token}` }) };
  const activity = createActivityWatcher({
    fetchEvents: async (after) => (await fetch(`/api/artifacts/${options.artifactId}/cap/events?after=${after}`, { headers: http.headers() })).json(),
    intervalMs: 500,
  });
  const manifest = await fetchManifest(http);
  const providers: Record<string, CapabilityProvider> = {};
  for (const entry of manifest) {
    const inner = createHttpProvider(entry.name, http);
    providers[entry.name] = entry.name === 'db' ? createDbProvider(inner, activity) : inner;
  }
  const host = createCapabilityHost({ frame: () => options.frame.contentWindow, providers, manifest: () => manifest });
  window.addEventListener('message', (event) => host.onMessage(event));
  activity.start();
}
