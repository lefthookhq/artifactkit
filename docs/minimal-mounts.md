# Two minimal mounts: a Node service and a Python sidecar

Both examples below are complete hosts, not excerpts: the smallest wiring `createApp` accepts.
Each is under 40 lines, imports only the published package (no checkout, no build step), and runs
from an empty directory on a machine with Node 22.22+ (or 24.15+/26) and, for the second one,
`python3`.

## A Node service

Publish one page, share it, and serve it from the same process:

```bash
mkdir ak-node && cd ak-node
npm init -y
npm i @artifactkitdev/core
cat > node-service.mjs <<'JS'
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
JS
node node-service.mjs
```

It prints the share link and a signed view URL, then keeps serving:

```
artifact http://localhost:8788/s/<43-character-token>
view     http://localhost:8788/v/<artifact-id>?t=<signed-view-token>
```

`/s/<token>` is the link you hand to a reader. `/v/<id>` is the authenticated viewer: it only
opens with a token the host mints with `mintViewToken(deps, { id, exp })`, so the example mints
one good for an hour. Without `?t=`, `/v/` answers `403` by design.

Check it from a second terminal — the page is served under the page contract (sandboxed, no
network):

```bash
curl -s http://localhost:8788/s/<token>
```

`createApp` is the composition root: it serves the REST API, `/docs`, `/openapi.json` and the
artifacts themselves. `deps` needs only `store`, `bodies`, `comments` and `runtime`; everything
else (state, webhooks, analytics, capabilities) is opt-in. Swap `createMemoryAdapter()` for
`createFsAdapter({ dir })` or `createPostgresAdapter({ query })` and nothing else changes.

## A Python sidecar

The kernel is TypeScript, so a Python service does not import it — it runs it as a sidecar process
and publishes over the documented HTTP API, using `urllib` and no client library:

```bash
mkdir ak-py && cd ak-py
npm init -y
npm i @artifactkitdev/core
cat > sidecar.mjs <<'JS'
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
JS
cat > app.py <<'PY'
"""Publish from Python: the ArtifactKit kernel runs as a sidecar process and Python speaks HTTP."""
import json
import os
import subprocess
import time
import urllib.request

PORT = os.environ.get("PORT", "8799")
BASE = f"http://127.0.0.1:{PORT}"


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        BASE + path, data=data, method=method, headers={"content-type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.load(response)


sidecar = subprocess.Popen(["node", "sidecar.mjs"], env={**os.environ, "PORT": PORT})
try:
    for _ in range(100):  # wait for the sidecar to accept connections
        try:
            call("GET", "/api/artifacts")
            break
        except OSError:
            time.sleep(0.1)
    page = "<!doctype html><html><body><h1>Weekly report</h1></body></html>"
    meta = call("POST", "/api/artifacts", {"title": "Weekly report", "html": page})
    share = call("POST", f"/api/artifacts/{meta['id']}/share")
    print("artifact", share["shareUrl"], flush=True)
    print("sidecar still serving on", BASE, flush=True)
    sidecar.wait()
finally:
    sidecar.terminate()
PY
python3 app.py
```

It prints the share link the sidecar minted, and then keeps the sidecar alive:

```
sidecar ready http://127.0.0.1:8799
artifact http://127.0.0.1:8799/s/<43-character-token>
sidecar still serving on http://127.0.0.1:8799
```

The Python process owns the policy and the content; the sidecar owns the store and the page
contract. Point the two at each other over `127.0.0.1` (as here), or run the sidecar once per host
and let every Python worker POST to it — the API routes are the same ones the CLI and the MCP
server use, so nothing here is a private surface.

Keep the same rule as elsewhere: publishing credentials stay server-side. Both examples use
`anonymousAuth` because they are single-owner development hosts; a shared deployment wants
`bearerAuth` and a token the Python service holds, never the browser.
