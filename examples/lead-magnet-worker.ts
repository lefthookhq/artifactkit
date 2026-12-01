/**
 * Lead-magnet deployment: one landing page behind a share link, and every open counted in PostHog.
 *
 *   npx wrangler kv namespace create LEAD_MAGNET   # put the id in wrangler.lead-magnet.jsonc
 *   npx wrangler secret put VIEW_SECRET -c wrangler.lead-magnet.jsonc
 *   npx wrangler secret put ADMIN_TOKEN -c wrangler.lead-magnet.jsonc
 *   npx wrangler secret put POSTHOG_API_KEY -c wrangler.lead-magnet.jsonc
 *   npx wrangler deploy -c wrangler.lead-magnet.jsonc
 *
 * What it is: the stock handler (`/s/:token`, `/v/:id?t=`) with its `EventSink` pointed at
 * `posthogTelemetry`, plus one admin route to mint the share link in the first place. The page is a
 * normal artifact, so `artifact.viewed` fires on a real serve with the artifact id, the version and
 * `channel: 'share'` — and with nothing else. No IP, no user agent, no referrer, no cookie: the
 * handler never reads them, so the adapter cannot forward them.
 *
 * Captures are handed to `ctx.waitUntil`, so a slow or failing PostHog never delays a page a visitor
 * is waiting for. A deployment that would rather measure synchronously can await the sink instead.
 */

import { createKvAdapter, type KVNamespaceLike } from '../src/adapters/cloudflare/kv.ts';
import { webCryptoSigner, webIds } from '../src/adapters/runtime/web.ts';
import { createArtifactHandler } from '../src/http/handler.ts';
import { publishArtifact, shareArtifact, type Deps } from '../src/application/artifacts.ts';
import {
  actorFromEvent,
  NO_TELEMETRY,
  posthogTelemetry,
  telemetryEventSink,
  type Telemetry,
} from '../src/adapters/telemetry/index.ts';
import type { EventSink } from '../src/ports/index.ts';

export interface Env {
  readonly ARTIFACTS: KVNamespaceLike;
  readonly VIEW_SECRET: string;
  /** PostHog project key (`phc_…`). Absent = serve pages, count nothing. */
  readonly POSTHOG_API_KEY?: string;
  /** `https://us.i.posthog.com` (default) or `https://eu.i.posthog.com`. */
  readonly POSTHOG_HOST?: string;
  /** Bearer token for `POST /api/artifacts`; absent disables the route. */
  readonly ADMIN_TOKEN?: string;
  /** Host the share URLs are built from; defaults to the request host. */
  readonly ARTIFACTS_HOST?: string;
}

/** The part of Workers' ExecutionContext this file uses. */
interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const text = (body: string, status: number): Response =>
  new Response(`${body}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);

    const telemetry: Telemetry = env.POSTHOG_API_KEY
      ? posthogTelemetry({
          apiKey: env.POSTHOG_API_KEY,
          ...(env.POSTHOG_HOST ? { host: env.POSTHOG_HOST } : {}),
        })
      : NO_TELEMETRY;

    if (url.pathname === '/' || url.pathname === '/health') {
      // Says whether capture is wired without ever echoing the key.
      return json({ ok: true, service: 'artifactkit-lead-magnet', telemetry: env.POSTHOG_API_KEY ? 'posthog' : 'off' });
    }

    if (!env.VIEW_SECRET || env.VIEW_SECRET.length < 16) {
      return text('VIEW_SECRET is not set (needs 16+ characters): `wrangler secret put VIEW_SECRET`', 503);
    }

    const kv = createKvAdapter(env.ARTIFACTS);
    const captured = telemetryEventSink(telemetry, { actor: actorFromEvent });
    // Fire-and-forget: the response does not wait on PostHog, and a failed capture is logged rather
    // than turned into a failed page.
    const events: EventSink = {
      async publish(batch) {
        ctx.waitUntil(
          captured.publish(batch).catch((error: unknown) => {
            console.error('[lead-magnet] telemetry capture failed', error);
          }),
        );
      },
    };

    const deps: Deps = {
      store: kv.store,
      bodies: kv.bodies,
      comments: kv.comments,
      runtime: {
        now: () => new Date(),
        ids: webIds,
        signer: await webCryptoSigner(env.VIEW_SECRET),
        events,
      },
    };

    if (url.pathname === '/api/artifacts' && request.method === 'POST') {
      if (!env.ADMIN_TOKEN) return text('ADMIN_TOKEN is not set; publishing is disabled', 503);
      const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      if (!bearer || bearer !== env.ADMIN_TOKEN) return json({ error: 'unauthorized' }, 401);

      const body = (await request.json().catch(() => null)) as { title?: string; html?: string; description?: string } | null;
      if (!body?.html || !body.title) return json({ error: 'invalid', message: 'title and html are required' }, 400);

      try {
        const published = await publishArtifact(deps, {
          title: body.title,
          html: body.html,
          ...(body.description ? { description: body.description } : {}),
          owner: 'lead-magnet',
        });
        const { token } = await shareArtifact(deps, { id: published.meta.id, by: 'lead-magnet' });
        return json(
          {
            id: published.meta.id,
            version: published.meta.version,
            shareUrl: `https://${env.ARTIFACTS_HOST || url.host}/s/${token}`,
          },
          201,
        );
      } catch (error) {
        console.error('[lead-magnet] publish failed', error);
        return json({ error: 'invalid', message: error instanceof Error ? error.message : 'publish failed' }, 400);
      }
    }

    // The host check is the route itself: this worker only answers on the artifacts hostname.
    const handler = createArtifactHandler({
      deps,
      artifactsHost: env.ARTIFACTS_HOST ?? '',
      frameAncestors: [],
    });
    return handler(request);
  },
};
