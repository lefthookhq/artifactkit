/** Shared setup for the Tier 3 capability tests: an artifact with grants, and pages opened through the real bridge, host and providers. */

import { publishArtifact } from '../src/application/artifacts.ts';
import type { RuntimePorts } from '../src/application/artifacts.ts';
import type { CapabilityProvider } from '../src/browser/host.ts';
import { PAGE_HTML, openAs, runtimeDeps, type SessionOptions } from './runtime-harness.ts';

export type Env = ReturnType<typeof runtimeDeps>;

const put = (env: Env, id: string, who: string, level: 'view' | 'interact' | 'admin') =>
  env.adapter.grants.put({ artifactId: id, subject: { kind: 'principal', id: who }, level, createdAt: 't', createdBy: 'u_sean' });

/** Publish a page that declares `capabilities`, with one person at each level. */
export async function makeArtifact(caps: Partial<RuntimePorts>, capabilities: Record<string, unknown>) {
  const env = runtimeDeps(caps);
  const { meta } = await publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities });
  await put(env, meta.id, 'u_admin', 'admin');
  await put(env, meta.id, 'u_contrib', 'interact');
  await put(env, meta.id, 'u_view', 'view');
  await put(env, meta.id, 'u_guest', 'view');
  return { env, id: meta.id };
}

export type Wrap = Record<string, (inner: CapabilityProvider) => CapabilityProvider>;

/** Open a page as one viewer, wrapping the HTTP provider of each named capability in its chrome provider. */
export const openPage = (env: Env, id: string, token: string, wrap: Wrap = {}, extra: Partial<SessionOptions> = {}) =>
  openAs(env, id, { token, ...extra, wrap: (name, provider) => (wrap[name] ? wrap[name](provider) : provider) });

/** Poll until `check` holds. The chrome long-polls, so state arrives a beat after the call that caused it. */
export async function until<T>(check: () => T | undefined | false | null, what: string, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
