/**
 * The chrome's HTTP-backed provider: turns a capability call into `POST …/cap/{cap}` with the viewer's
 * session (the embedding app's `fetch`, same-origin cookies or a bearer). The page never learns the URL.
 */

import type { CapabilityProvider } from '../host.ts';

export interface HttpProviderOptions {
  readonly artifactId: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** Extra headers (a bearer token, the share token for a link visitor). */
  readonly headers?: () => Record<string, string>;
  /**
   * Arguments only the chrome knows and the page must not be trusted to supply: the version this
   * frame loaded (for `artifact.publish`). Merged over what the page sent.
   */
  readonly trusted?: () => Record<string, unknown>;
}

export class CapabilityHttpError extends Error {
  readonly code: string;
  readonly detail: Record<string, unknown>;
  constructor(code: string, message: string, detail: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const base = (options: HttpProviderOptions) =>
  `${(options.baseUrl ?? '').replace(/\/$/, '')}/api/artifacts/${encodeURIComponent(options.artifactId)}/cap`;

async function send(options: HttpProviderOptions, url: string, init: RequestInit): Promise<unknown> {
  const request = options.fetch ?? globalThis.fetch;
  const response = await request(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers: { 'content-type': 'application/json', ...(options.headers?.() ?? {}) },
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const { error, message, ...detail } = body;
    throw new CapabilityHttpError(typeof error === 'string' ? error : 'unavailable', typeof message === 'string' ? message : `Request failed (${response.status})`, detail);
  }
  return body;
}

/** What this viewer can run, from the server: the chrome hands it to the capability host as the manifest. */
export async function fetchManifest(options: HttpProviderOptions): Promise<{ name: string; chromeOnly: boolean; live?: boolean; config: Record<string, unknown> }[]> {
  const body = (await send(options, base(options), { method: 'GET' })) as { manifest?: { name: string; chromeOnly: boolean; live?: boolean; config: Record<string, unknown> }[] };
  return body.manifest ?? [];
}

export function createHttpProvider(cap: string, options: HttpProviderOptions): CapabilityProvider {
  return {
    async call(op, args) {
      const body = (await send(options, `${base(options)}/${encodeURIComponent(cap)}`, {
        method: 'POST',
        body: JSON.stringify({ op, args: { ...args, ...(options.trusted?.() ?? {}) } }),
      })) as { result?: unknown };
      return body.result ?? null;
    },
  };
}
