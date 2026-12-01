/**
 * Driving adapter: a framework-free fetch handler. Mount it wherever — a Worker, a Node server, a
 * framework route — and it serves staff views and share links with the policy attached.
 *
 * The host check is deliberate: this handler answers only on the artifacts host, so an MCP endpoint
 * sharing the deployment never serves artifact routes and vice versa.
 */

import { serveArtifact, toCode, type Deps } from '../application/artifacts.ts';
import { ERROR_PAGE_CSP } from '../domain/policy/csp.ts';
import { ARTIFACT_ID_PATTERN } from '../domain/artifact/artifact.ts';

export interface HandlerOptions {
  readonly deps: Deps;
  /** Only requests addressed to this host are served. Empty string disables the check (tests, demo). */
  readonly artifactsHost: string;
  /** Origins allowed to frame a staff view. */
  readonly frameAncestors: readonly string[];
  /** Seconds since epoch; injectable so token expiry is testable. */
  readonly nowSeconds?: () => number;
}

const COMMON: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function createArtifactHandler(options: HandlerOptions): (request: Request) => Promise<Response> {
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  return async (request) => {
    if (options.artifactsHost) {
      const host = (request.headers.get('host') ?? '').toLowerCase();
      const url = new URL(request.url);
      if (host !== options.artifactsHost && url.hostname !== options.artifactsHost) return notFound();
    }

    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return plain(405, 'Method not allowed', { Allow: 'GET, HEAD' });

    const url = new URL(request.url);
    const view = /^\/v\/([^/]+)\/?$/.exec(url.pathname);
    const share = /^\/s\/([^/]+)\/?$/.exec(url.pathname);

    try {
      if (share?.[1] && SHARE_TOKEN.test(share[1])) {
        const served = await serveArtifact(options.deps, { kind: 'share', token: share[1] }, {
          frameAncestors: [],
          nowSeconds: nowSeconds(),
          viewTokenTtl: 0,
          recordView: method === 'GET',
        });
        return page(served.html, method, { ...served, frameAncestors: [] });
      }
      if (view?.[1] && ARTIFACT_ID_PATTERN.test(view[1])) {
        const versionParam = url.searchParams.get('v');
        const version = versionParam && /^[1-9]\d{0,5}$/.test(versionParam) ? Number(versionParam) : undefined;
        const served = await serveArtifact(
          options.deps,
          { kind: 'view', id: view[1], token: url.searchParams.get('t'), ...(version ? { version } : {}) },
          {
            frameAncestors: options.frameAncestors,
            nowSeconds: nowSeconds(),
            viewTokenTtl: 0,
            // Only a GET renders a page, so only a GET is a view. HEAD asks for headers, and a
            // conditional 304 (should this handler grow one) asks for nothing at all: counting either
            // would report one visit twice.
            recordView: method === 'GET',
          },
        );
        return page(served.html, method, served);
      }
      return notFound();
    } catch (error) {
      const code = toCode(error);
      const detail = Object.fromEntries(
        Object.entries((error as { detail?: Record<string, unknown> }).detail ?? {}).map(([k, v]) => [k, String(v)]),
      );
      if (code === 'not_found') return notFound();
      if (code === 'forbidden') return plain(403, messageOf(error), detail);
      if (code === 'conflict') return plain(409, messageOf(error), detail);
      if (code === 'invalid') return plain(400, messageOf(error), detail);
      console.error('[artifactkit] serve failed', error);
      return plain(503, 'Artifact storage is unavailable; try again shortly.', { 'Retry-After': '30' });
    }
  };
}

function page(
  html: string,
  method: string,
  served: { csp: string; cacheControl: string; frameAncestors: readonly string[] },
): Response {
  return new Response(method === 'HEAD' ? null : html, {
    status: 200,
    headers: {
      ...COMMON,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': served.csp,
      'Cache-Control': served.cacheControl,
      ...(served.frameAncestors.length === 0 ? { 'X-Frame-Options': 'DENY' } : {}),
    },
  });
}

const notFound = () => plain(404, 'Not found');

function plain(status: number, text: string, extra: Record<string, string> = {}): Response {
  return new Response(`${text}\n`, {
    status,
    headers: {
      ...COMMON,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Security-Policy': ERROR_PAGE_CSP,
      'Cache-Control': 'private, no-store',
      ...extra,
    },
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
