// The sidecar: ArtifactKit's store and HTTP handler, owned by a Node process.
import { createServer } from 'node:http';
import { createApp } from '@artifactkitdev/core/http/app';
import { createMemoryAdapter, nodeRuntime } from '@artifactkitdev/core';
import { anonymousAuth } from '@artifactkitdev/core/mcp';

const port = Number(process.env.PORT ?? 8799);
const base = `http://127.0.0.1:${port}`;
const adapter = createMemoryAdapter();
const deps = {
  store: adapter.store,
  bodies: adapter.bodies,
  comments: adapter.comments,
  runtime: nodeRuntime({ secret: 'dev-secret-change-me-0123456789' }),
};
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
}).listen(port, () => console.log(`sidecar ready ${base}`));
