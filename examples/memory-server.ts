/**
 * The whole thing, running, with no cloud account and no database:
 *
 *   npm run demo      # http://localhost:8788
 *
 * It publishes an artifact, shares it, mints a staff view token, and serves both routes through the
 * framework-free handler. Swap `createMemoryAdapter()` for any adapter that satisfies the ports.
 */

import { createServer } from 'node:http';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { nodeRuntime, randomIds } from '../src/adapters/runtime/node.ts';
import { mintViewToken, publishArtifact, shareArtifact, type Deps } from '../src/application/artifacts.ts';
import { openThread } from '../src/application/comments.ts';
import { createArtifactHandler } from '../src/http/handler.ts';

const PORT = Number(process.env.PORT ?? 8788);
const HOST = process.env.ARTIFACTS_HOST ?? 'localhost';

const adapter = createMemoryAdapter();
const deps: Deps = {
  store: adapter.store,
  bodies: adapter.bodies,
  comments: adapter.comments,
  runtime: nodeRuntime({
    secret: process.env.VIEW_SECRET ?? 'dev-secret-change-me-0123456789',
    events: { publish: async (events) => console.log('[event]', events.map((e) => e.type).join(', ')) },
  }),
};

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Q1 plan</title>
<style>body{font:15px/1.6 -apple-system,system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1.5rem}
h1{font-size:1.6rem;margin-bottom:.25rem}h2{font-size:1rem;margin-top:2rem;color:#555}
.lh-card{border:1px solid #e5e7eb;border-radius:10px;padding:1rem;margin:1rem 0}</style></head>
<body>
<h1>Q1 plan</h1>
<p>Three bets, one deadline.</p>
<section><h2>Why this matters now</h2><div class="lh-card">Renewal motion lands in March.</div></section>
<section><h2>What we ship</h2><div class="lh-card">Partner directory, then the migration guide.</div></section>
</body></html>`;

const published = await publishArtifact(deps, { title: 'Q1 plan', html: PAGE, owner: 'demo' });
const id = published.meta.id;
const { token: shareToken } = await shareArtifact(deps, { id, by: 'demo' });

await openThread(deps, {
  artifactId: id,
  anchorId: 'h2:demo:1',
  anchorText: 'Why this matters now',
  version: 1,
  authorId: 'demo',
  authorName: 'Sean',
  body: 'Lead with this — the renewal date is the whole argument.',
});

const viewToken = await mintViewToken(deps, { id, exp: Math.floor(Date.now() / 1000) + 900 });
const handler = createArtifactHandler({ deps, artifactsHost: HOST, frameAncestors: [] });

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `localhost:${PORT}`}`);
  const request = new Request(url, {
    method: req.method ?? 'GET',
    headers: req.headers as Record<string, string>,
  });
  const response = await handler(request);
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
});

server.listen(PORT, () => {
  console.log(`artifact     ${id}`);
  console.log(`staff view   http://${HOST}:${PORT}/v/${id}?t=${viewToken}`);
  console.log(`share link   http://${HOST}:${PORT}/s/${shareToken}`);
  console.log(`unknown id   ${randomIds.artifactId()} (for comparison)`);
});
