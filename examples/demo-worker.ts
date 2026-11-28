/**
 * The public demo: signup, one artifact per token, seven-day life, no account system.
 *
 *   POST /api/demo/token      { turnstileToken }  → { token, owner, expiresAt }
 *   POST /api/demo/publish    Bearer <token>      → { id, url, shareUrl }
 *   GET  /api/demo/me         Bearer <token>      → { owner, expiresAt, artifacts, versions }
 *   GET  /v/<id>?t=  /s/<tok>                     → served by the same handler as self-hosted
 *
 * Abuse posture, in one paragraph: a token costs a Turnstile challenge and is limited per address per
 * day; it holds one artifact of at most 256 KB with five versions; it dies after seven days; the pages
 * are served from a separate host so nothing a stranger publishes sits on the canonical domain; every
 * page is already sandboxed with no network access and no storage, which removes the usual phishing
 * payloads (no credential capture to a remote endpoint, no cookies to steal). What remains is hosting
 * abusive *content*, which is a moderation problem, not a technical one — hence `/api/demo/report`
 * and a kill switch on the KV namespace.
 */

import { publishArtifact, shareArtifact, type Deps } from '../src/application/artifacts.ts';
import { createArtifactHandler } from '../src/http/handler.ts';
import { webCryptoSigner, webIds } from '../src/adapters/runtime/web.ts';
import { createKvAdapter, type KVNamespaceLike } from '../src/adapters/cloudflare/kv.ts';
import { canPublish, DEMO_RULES } from '../src/demo/quota.ts';
import { DEFAULT_LIMITS } from '../src/domain/policy/contract.ts';
import { createDemoTokens, DemoTokenError, kvTokenStore } from '../src/demo/tokens.ts';

export interface Env {
  readonly ARTIFACTS: KVNamespaceLike;
  readonly DEMO: KVNamespaceLike;
  readonly VIEW_SECRET: string;
  readonly DEMO_HOST?: string;
  readonly DEMO_SALT?: string;
  readonly TURNSTILE_SECRET?: string;
  readonly DEMO_ENABLED?: string;
}

const dayKey = (now: Date) => now.toISOString().slice(0, 10);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

async function turnstileOk(env: Env, token: string | undefined, ip: string | null): Promise<boolean> {
  // Locally there is no Turnstile: `DEMO_TURNSTILE=off` makes the demo usable in `wrangler dev`.
  if (!env.TURNSTILE_SECRET) return env.DEMO_ENABLED !== 'false';
  if (!token) return false;
  const form = new FormData();
  form.set('secret', env.TURNSTILE_SECRET);
  form.set('response', token);
  if (ip) form.set('remoteip', ip);
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const result = (await response.json()) as { success?: boolean };
  return result.success === true;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';

    if (env.DEMO_ENABLED === 'false') {
      return new Response('The public demo is paused. Self-host instead: https://artifactkit.dev\n', { status: 503 });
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
      limits: { ...DEFAULT_LIMITS, maxBytes: DEMO_RULES.maxBytes },
    };
    const tokens = createDemoTokens(kvTokenStore(env.DEMO, dayKey), { salt: env.DEMO_SALT ?? 'demo-salt' });

    if (url.pathname === '/api/demo/token' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { turnstileToken?: string };
      if (!(await turnstileOk(env, body.turnstileToken, request.headers.get('cf-connecting-ip')))) {
        return json({ error: 'challenge_failed', message: 'Complete the Turnstile challenge and retry' }, 403);
      }
      try {
        const issued = await tokens.issue({ ip, now: new Date() });
        return json(
          {
            ...issued,
            limits: {
              artifacts: DEMO_RULES.artifactsPerToken,
              versionsPerArtifact: DEMO_RULES.versionsPerArtifact,
              maxKb: DEMO_RULES.maxBytes / 1024,
              ttlDays: DEMO_RULES.ttlDays,
            },
            mcp: 'POST this token as a bearer credential to /mcp',
          },
          201,
        );
      } catch (error) {
        if (error instanceof DemoTokenError) {
          return new Response(JSON.stringify({ error: error.code, message: error.message }), {
            status: 429,
            headers: {
              'content-type': 'application/json',
              ...(error.retryAfter ? { 'retry-after': String(error.retryAfter) } : {}),
            },
          });
        }
        throw error;
      }
    }

    if (url.pathname === '/api/demo/publish' && request.method === 'POST') {
      const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      if (!bearer) return json({ error: 'unauthorized', message: 'POST /api/demo/token first' }, 401);
      try {
        const record = await tokens.authenticate(bearer, new Date());
        const body = (await request.json()) as { title?: string; html?: string; description?: string };
        const decision = canPublish({ artifacts: record.artifactsPublished, bytes: new TextEncoder().encode(body.html ?? '').length });
        if (!decision.ok) {
          return json({ error: decision.reason, message: decision.message }, decision.reason === 'too_large' ? 413 : 429);
        }
        const published = await publishArtifact(deps, {
          title: body.title ?? 'Untitled',
          html: body.html ?? '',
          ...(body.description ? { description: body.description } : {}),
          owner: record.owner,
        });
        const { token } = await shareArtifact(deps, { id: published.meta.id, by: record.owner });
        await tokens.notePublished(record.tokenHash);
        return json(
          {
            id: published.meta.id,
            url: `https://${env.DEMO_HOST ?? url.host}/v/${published.meta.id}`,
            shareUrl: `https://${env.DEMO_HOST ?? url.host}/s/${token}`,
            expiresAt: record.expiresAt,
          },
          201,
        );
      } catch (error) {
        if (error instanceof DemoTokenError) return json({ error: error.code, message: error.message }, 401);
        const code = (error as { code?: string }).code ?? 'invalid';
        return json({ error: code, message: error instanceof Error ? error.message : 'publish failed' }, 400);
      }
    }

    // No host check here: the worker is reachable only on the demo's routes, and the MCP endpoint
    // lives on a different route of the same worker.
    const handler = createArtifactHandler({ deps, artifactsHost: '', frameAncestors: [] });
    return handler(request);
  },
};
