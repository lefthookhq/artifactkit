// A complete ArtifactKit host in one file: publish a page, then serve it.
import { createServer } from 'node:http';
import { createApp } from '@artifactkitdev/core/http/app';
import { createMemoryAdapter, mintViewToken, nodeRuntime, publishArtifact, shareArtifact } from '@artifactkitdev/core';
import { anonymousAuth } from '@artifactkitdev/core/mcp';

const port = Number(process.env.PORT ?? 8788);
const base = `http://localhost:${port}`;
const adapter = createMemoryAdapter();
const deps = {
  store: adapter.store,
  bodies: adapter.bodies,
  comments: adapter.comments,
  runtime: nodeRuntime({ secret: 'dev-secret-change-me-0123456789' }),
};
const published = await publishArtifact(deps, {
  title: 'Hello',
  html: '<!doctype html><html><body><h1>Hello from ArtifactKit</h1></body></html>',
  owner: 'demo',
});
const { token } = await shareArtifact(deps, { id: published.meta.id, by: 'demo' });
const viewToken = await mintViewToken(deps, {
  id: published.meta.id,
  exp: Math.floor(Date.now() / 1000) + 3600,
});
const app = createApp({ deps, auth: anonymousAuth('demo'), artifactsHost: '', frameAncestors: [], baseUrl: base });

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = new Request(new URL(req.url ?? '/', base), {
    method: req.method ?? 'GET',
    headers: req.headers,
    ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
  });
  const response = await app(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => {
  console.log(`artifact ${base}/s/${token}`);
  console.log(`view     ${base}/v/${published.meta.id}?t=${encodeURIComponent(viewToken)}`);
});
