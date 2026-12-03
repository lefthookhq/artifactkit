# Hosting, domains, and the MCP surface

Three moving parts: where the pages are served, what the domains point at, and how agents reach the
tools. None of them is in the core — that is why they are configuration here and not code.

## 1. Serving (pick one)

### Cloudflare Workers + KV — the reference deployment

`wrangler.jsonc` deploys `examples/worker.ts`. It is the same fetch handler the Node demo runs; only
`BodyStore`/`ArtifactStore` (KV) and `TokenSigner` (WebCrypto) differ.

```bash
npm i -D wrangler
npx wrangler kv namespace create ARTIFACTS      # copy the id into wrangler.jsonc
npx wrangler secret put VIEW_SECRET             # ≥16 characters; rotating it invalidates view links only
npx wrangler deploy
npx wrangler deploy -c wrangler.redirect.jsonc  # the .io → .dev redirect
```

What you get: `/v/<id>?t=<token>` for staff views, `/s/<token>` for public links, `/health` for a
probe. Staff-view tokens are minted by your MCP server (or any caller holding `VIEW_SECRET`), which
is what keeps the worker stateless.

Local check, no account needed: `printf 'VIEW_SECRET=local-dev-secret-0123456789\n' > .dev.vars` then
`npx wrangler dev --local` — `/health` answers, a KV-backed `/v/<id>?t=` serves 200 with the policy
header, a missing token is 403, an unknown share link is 404. That is the exact configuration this
repo was verified with; `.dev.vars` is gitignored.

**KV capabilities, stated plainly:** no compare-and-set, listings propagate for up to a minute, and
bodies/metadata are separate writes. That means "last writer wins" between *instances*. For one writer
— a personal server, a team behind one MCP — it is correct in practice. For concurrent agents, run the
Postgres adapter. Do not run KV and pretend it is Postgres.

### Docker / any Node host

```bash
npm ci && npm run build
VIEW_SECRET=$(openssl rand -hex 32) npm run demo   # or mount examples/memory-server.ts behind your proxy
```

With the filesystem adapter, pin **one instance** and put a volume on the data directory: the fs
adapter also lacks compare-and-set, and two replicas over one volume is two writers.

## 2. Domains

| Domain | Points at | Record |
|---|---|---|
| `artifactkit.dev` | the serving worker | Workers custom domain (Cloudflare manages the record) |
| `artifactkit.io` | the redirect worker | Workers custom domain, or an A/AAAA-free `_redirect` rule |

Both zones must live in the same Cloudflare account as the workers. If `.io` stays outside Cloudflare,
a plain 301 at that registrar does the same job; the redirect worker is only there so the mapping is
versioned with the code.

`artifactkit.dev` is canonical: links, npm README, docs. `.io` is insurance for people who type it.

## 3. The MCP surface

`src/mcp/tools.ts` exposes seven tools over the same use cases the HTTP adapter uses:

`artifact_publish` · `artifact_update` · `artifact_get` · `artifact_list` · `artifact_share` ·
`artifact_unshare` · `artifact_delete`

It is framework-free: `createArtifactTools(deps, options)` returns specs plus a `call()`. Mount it on
the official SDK, or — the case this was built for — roll it into an MCP server you already run:

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerArtifactTools } from '@artifactkitdev/core/mcp';
import { delegatedAuth } from '@artifactkitdev/core/mcp';

const server = new McpServer({ name: 'internal-mcp', version: '1.0.0' });

registerArtifactTools(server, deps, {
  auth: delegatedAuth(),
  baseUrl: 'https://artifactkit.dev',
  // your server already authenticated; hand it the principal it resolved
  principalFrom: (extra) => ({ principal: { id: extra?.session?.user?.id ?? 'anonymous' } }),
});
```

`McpServer.registerTool()` wants a Zod schema or raw shape, not JSON Schema. With it, pass a
`schemaAdapter` (Zod 4: `(s) => z.fromJSONSchema(s).shape`); `only: [...]` mounts a subset of the tools.

`registerArtifactTools` uses `registerTool()` when the SDK has it and falls back to `tool()`, so it
mounts on either generation. Nothing else in the repo imports the SDK — that is deliberate, so a host
server can pin its own version.

### Auth is a policy, default off

| Mode | Use when | Owner identity |
|---|---|---|
| `anonymous` (default) | laptop, VPN, single-user box | one configured owner name |
| `bearer` | shared server, agents with tokens | token → owner map, constant-time compare |
| `delegated` | mounted inside a server that already authenticates | the host's principal, passed in |

```bash
ARTIFACTKIT_AUTH=bearer ARTIFACTKIT_TOKENS="tok_a=sean,tok_b=priya"
```

Ownership is always the authenticated principal — never an argument the model supplies. `artifact_list`
returns only that owner's artifacts, `artifact_get` refuses someone else's, and update/share/delete go
through the aggregate's owner check.

Not built yet, on purpose: an MCP OAuth server. If the host already speaks OAuth, use `delegated`;
building a second OAuth server for a self-hosted tool is the wrong default.

## 4. Operational notes

- **Rotating `VIEW_SECRET`** invalidates every outstanding staff view link (they live minutes) and
  nothing else: share links use random tokens in the store, not signatures.
- **Share-link revocation** is immediate in the store, but the worker sends `private, max-age=60`, so a
  reader's browser may show a cached copy for up to a minute.
- **KV eventual listing** means a freshly published artifact can take up to a minute to appear in
  `artifact_list`. `artifact_get` by id is immediate.
- **Backups**: the store is the source of truth. For KV, `wrangler kv key list` → export; for fs, copy
  the data directory; for Postgres, `pg_dump`.

## 5. What each adapter gives you

| | memory | filesystem | Cloudflare KV | Postgres |
|---|---|---|---|---|
| artifacts, bodies, shares | yes | yes | yes | yes |
| artifact state | yes | yes | yes | yes |
| state compare-and-set | yes | yes (single process) | **no** — throws `unsupported` | yes |
| event log (activity cursor) | yes | yes (single process) | **no** | yes |
| webhook subscriptions | yes | — | — | yes |
| concurrent processes | no | no | yes | yes |

Two gaps are deliberate. KV cannot compare-and-set and has no monotonic sequence, so a KV-only
deployment has state but no activity cursor and no webhooks: **put the event log and subscriptions in
Postgres** (Hyperdrive on Workers, or any managed Postgres) if you want them. The filesystem adapter
is single-process for the same reason it always was, and its event cursor comes from a counter file.

Everything is a port, so the missing cells are an adapter away rather than a redesign.
