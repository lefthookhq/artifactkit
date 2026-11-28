/**
 * Cloudflare Worker deployment of artifactkit.
 *
 *   wrangler kv namespace create ARTIFACTS     # put the id in wrangler.jsonc
 *   wrangler secret put VIEW_SECRET            # ≥16 characters
 *   wrangler deploy
 *
 * Two routes matter: `/v/<id>?t=<token>` (staff view) and `/s/<token>` (public share link). Both are
 * served by the same framework-free handler the Node demo uses; only the store and the signer change.
 * See docs/hosting.md for DNS and for mounting the MCP tools on this same worker.
 */

import { createKvAdapter, type KVNamespaceLike } from '../src/adapters/cloudflare/kv.ts';
import { webCryptoSigner, webIds } from '../src/adapters/runtime/web.ts';
import { createArtifactHandler } from '../src/http/handler.ts';
import type { Deps } from '../src/application/artifacts.ts';

export interface Env {
  readonly ARTIFACTS: KVNamespaceLike;
  readonly VIEW_SECRET: string;
  readonly ARTIFACTS_HOST?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/' || url.pathname === '/health') {
      return new Response(
        JSON.stringify({ ok: true, service: 'artifactkit', routes: ['/v/:id?t=', '/s/:token'] }, null, 2),
        { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
      );
    }

    // A missing secret used to surface as a 500 on every artifact route; say what is wrong instead.
    if (!env.VIEW_SECRET || env.VIEW_SECRET.length < 16) {
      return new Response('VIEW_SECRET is not set (needs 16+ characters): `wrangler secret put VIEW_SECRET`\n', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    const kv = createKvAdapter(env.ARTIFACTS);
    const deps: Deps = {
      store: kv.store,
      bodies: kv.bodies,
      comments: kv.comments,
      runtime: {
        now: () => new Date(),
        ids: webIds,
        signer: await webCryptoSigner(env.VIEW_SECRET),
        events: { publish: async () => {} },
      },
    };

    const handler = createArtifactHandler({
      deps,
      // Requests reach this worker through the custom domain, so the Host check is the route itself.
      artifactsHost: env.ARTIFACTS_HOST ?? '',
      frameAncestors: [],
    });

    return handler(request);
  },
};
