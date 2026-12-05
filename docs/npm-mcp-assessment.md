# npm MCP servers: hosted personal MCP assessment

Audited source on 2026-12-01 America/New_York. This is a source review, not a penetration test,
live npm write test or integration deployment. No npm credentials were accessed or supplied.

- `mgcrea/mcp-npm`: version 0.4.0, commit `632ec70f3644acc0f932b2cecc16f9a4b456ea1c`.
- `YawLabs/npmjs-mcp`: version 0.17.5, commit `8a843da324eca3ea85a8ce3332b54597f7169b91`.

## Recommendation

For hosted package intelligence and release monitoring, favor a pinned **YawLabs/npmjs-mcp**
stdio process behind the personal server's existing authenticated gateway, initially without an
npm token and with an explicit read-tool allowlist. It provides the better credential-free discovery
surface. This is a conditional integration recommendation: the hosted personal server's source,
runtime and process isolation were not provided or audited here.

Keep publishing in ArtifactKit's protected GitHub OIDC workflow. Keep npm account governance and
trust bootstrap human-operated through the official CLI/UI. Do not give the hosted personal server
a broad publishing credential merely to monitor packages. Evaluate **mgcrea/mcp-npm** as a separate,
operator-invoked local administration tool if its trust-management implementation is updated.

## Comparison from source

| Concern | mgcrea/mcp-npm | YawLabs/npmjs-mcp |
| --- | --- | --- |
| Transport | CLI connects `StdioServerTransport`; Docker packaging available. Library exports `createServer`, client and registration APIs. | CLI connects `StdioServerTransport`; published entry starts the server as a side effect. No clean exported factory. |
| Native remote service | No HTTP listener, inbound OAuth or remote authorization layer in the inspected server. | Same. A hosted URL does not follow from its MCP support. |
| Hosted fit | Node >=22; Node 24 Docker image runs as nonroot. Library embedding possible but SDK v2 (`@modelcontextprotocol/server`) may differ from the host. | Node >=20.11; bundled SDK v1 (`@modelcontextprotocol/sdk`) and Zod, no declared runtime dependencies. Separate stdio process avoids host SDK conflicts. |
| No-credential behavior | Registration returns early after auth/security tools. Most public package metadata/search/download tools are NOT registered without a configured token, despite the registry data being public. | Public search/package/download/analysis tools work without token. All tool groups are registered, including writes; write handlers generally require auth. |
| npm authentication | `NPM_TOKEN`, config file, registry-matching npmrc; in-memory login session/reload; browser, static, TOTP or disabled OTP modes. | `NPM_TOKEN` environment variable. No npmrc/session loading in its HTTP client. Interactive restricted actions return human CLI guidance. |
| Write controls | `NPM_ALLOW_WRITES` false removes mutation tools. Some destructive operations require schema `confirm: true`. Generic `npm_request` permits unconfirmed writes when writes are enabled. | Write tools always advertised; selected destructive handlers enforce `confirm: true`; metadata annotations alone are not authorization. No comparable global read-only registration switch found. |
| Administration | Package publishing/unpublishing, tags, deprecation, trust read/set/delete/batch, organization/team/access/token operations and raw registry requests. | Tags, deprecation, owners, access/MFA, org/team membership and permissions, token revocation. Trust listing and provenance inspection; no trust-create/delete or actual package-publish tool found. Publish preflight is guidance/checking. |
| Security/dependency intelligence | Package/search/download/advisory tools and compact outputs. | Wider public dependency-tree, license, comparison, health/release-frequency, provenance, signing-key and audit tools. |
| Maintenance evidence | Git history begins Sep 2026; latest commit Oct 31; tagged through v0.4.0; CI, tests, typecheck and Docker smoke coverage. Smaller, young project. | Git history begins Apr 2026; latest release Nov 29; many version tags and substantial tests/security policy. No `.github/workflows` directory in inspected HEAD, so continuous external checks are not established by this checkout. |

The transport, authentication and capability conclusions above come from pinned source:
[mgcrea registration](https://github.com/mgcrea/mcp-npm/blob/632ec70f3644acc0f932b2cecc16f9a4b456ea1c/src/tools/index.ts),
[mgcrea server factory](https://github.com/mgcrea/mcp-npm/blob/632ec70f3644acc0f932b2cecc16f9a4b456ea1c/src/server.ts),
[YawLabs entry point](https://github.com/YawLabs/npmjs-mcp/blob/8a843da324eca3ea85a8ce3332b54597f7169b91/src/index.ts),
[YawLabs API](https://github.com/YawLabs/npmjs-mcp/blob/8a843da324eca3ea85a8ce3332b54597f7169b91/src/api.ts).
Tests were inspected but neither MCP project's suite was installed or run. Repository activity is
evidence of maintenance, not assurance of security or comprehensive live-registry compatibility.

## Material security and compatibility findings

### mgcrea: trust assumptions are stale

`src/tools/trust.ts` reads only the first returned trust entry and assumes a package permits one
publisher. Replacement deletes that entry before creating another. If creation fails, the old
authorization is already gone; this is not an atomic transaction. Current npm permits multiple
trusted publishers. It can therefore reject a valid additive use case or remove an unrelated publisher.
Do not expose trust mutations until multiple-entry behavior and partial failure recovery are tested.

`src/client/registry.ts` also retains the one-publisher assumption in its conflict remedy. This
is a concrete maintenance gap relevant to ArtifactKit's release requirements, rather than merely
a question of popularity. See [pinned trust implementation](https://github.com/mgcrea/mcp-npm/blob/632ec70f3644acc0f932b2cecc16f9a4b456ea1c/src/tools/trust.ts)
and [current npm trust model](https://docs.npmjs.com/trusted-publishers/).

### mgcrea: write enablement expands the boundary significantly

The raw `npm_request` tool has no operation-specific confirmation after writes are enabled.
Publishing accepts a local directory and uses `npm pack`, which can execute package lifecycle/build
scripts with process environment access. Local-path restrictions, isolation and removal of this tool
are necessary before granting it remote access. Registry writes retry on 5xx without differentiating
ambiguous mutation outcomes; an already applied write may be replayed. The main registry request
path has no explicit overall fetch timeout in the inspected implementation.

Default read-only registration is useful, but it is not a per-package authorization boundary.
Automatic npmrc loading also means an operator's mounted home directory may silently supply
credentials. TOTP mode would colocate the second-factor seed with the registry credential on the
server; do not use it for the hosted integration. For headless administration, disable interactive
OTP behavior and route the necessary human action out of band. Sources:
[raw request tool](https://github.com/mgcrea/mcp-npm/blob/632ec70f3644acc0f932b2cecc16f9a4b456ea1c/src/tools/request.ts),
[packing](https://github.com/mgcrea/mcp-npm/blob/632ec70f3644acc0f932b2cecc16f9a4b456ea1c/src/client/tarball.ts),
[registry retries](https://github.com/mgcrea/mcp-npm/blob/632ec70f3644acc0f932b2cecc16f9a4b456ea1c/src/client/registry.ts).

### YawLabs: good read surface, not a hosted authorization boundary

Every write tool remains in discovery even without credentials. Enforce a name-based read-only
allowlist at both discovery and invocation in the gateway. Do not rely on `readOnlyHint`, agent
instructions, or a model supplying a `confirm` boolean as proof that a human authorized a mutation.
Governance actions have npm-side interactive 2FA limitations; a token is not universal headless access.

Its client has bounded request timeouts and more careful retry behavior: no write retries after
network/timeout or gateway 502/504 errors. Writes can still retry on 429/503, so reconciliation is
appropriate after any uncertain registry response. Public tools should remain credential-free;
private reads, if ever needed, get a separate narrowly scoped read-only credential.

The package bundles SDK/Zod into its output. Zero declared runtime dependencies does not mean
zero supply-chain dependencies: scan the build lockfile and track bundled component updates too.
The optional oam runtime/sandbox launcher adds another upstream; use the ordinary pinned Node
entry point initially rather than adding that runtime to the personal server.

The hook tools are an example of advertised surface exceeding registry capability: the current
source explicitly reports npm's public hook API has been removed. Do not expose nonfunctional
tools or assume a README's tool count equals supported administration. Sources:
[hook implementation](https://github.com/YawLabs/npmjs-mcp/blob/8a843da324eca3ea85a8ce3332b54597f7169b91/src/tools/hooks.ts),
[bundle configuration](https://github.com/YawLabs/npmjs-mcp/blob/8a843da324eca3ea85a8ce3332b54597f7169b91/build.mjs).

## Hosted integration shape and acceptance checks

Reuse the personal MCP server's existing upstream stdio bridge if it has one. Otherwise prefer an
established authenticated Streamable HTTP-to-stdio gateway over a custom HTTP implementation.
Run a pinned process/container digest as nonroot, without the operator's home, npmrc, repository
mounts or publishing credentials. Keep it on an internal interface behind gateway authentication.

The inbound identity authorizing a client to call the personal MCP server is separate from an
outbound npm credential. npm bearer tokens are not client OAuth tokens. If the gateway is shared,
avoid process-global credentials/sessions crossing users; use separate processes and credentials
per authorized principal. Set fixed upstream registry endpoints, network/response-size/time limits,
rate limits and redacted audit logs. Treat README/registry content as untrusted tool data.

Initial allowlist candidates from YawLabs: `npm_search`, `npm_package`, `npm_version`,
`npm_versions`, `npm_dist_tags`, `npm_provenance`, `npm_downloads`, `npm_dependencies`,
`npm_health`, `npm_release_frequency`, `npm_audit`. Select only the subset useful to the host
and use its existing deferred-tool mechanism. Exclude token/profile details, writes, hooks and
raw request capabilities. Registry/provenance checks complement GitHub workflow monitoring;
they cannot approve or trigger ArtifactKit publication.

Before enabling the integration:

1. Confirm the actual host supports long-lived child processes or containers. An edge/serverless
   isolate that cannot spawn processes needs a separate service, not a direct stdio dependency.
2. Initialize and list tools through the real remote MCP client. Verify unauthorized clients fail
   and disallowed tool calls are rejected even when invoked directly by name.
3. Exercise public package, scoped package, nonexistent version, provenance and rate-limit errors
   with **no npm credential**. Verify output limits and failure timeouts.
4. Test that secrets and environment values never appear in results/logs and that one client's
   state cannot affect another client's authorization.
5. Pin the reviewed artifact and record rollback; monitor upstream changes and dependency advisories.

These are proposed integration acceptance checks, not completed test results. Integrating either
server or enabling npm write access is outside this audit's implementation scope.

## Prefer official tooling for administration

The official [npm trust CLI](https://docs.npmjs.com/cli/v12/commands/npm-trust/) now provides
GitHub/GitLab/CircleCI trust creation, listing and revocation, including bulk use. That removes
much of the reason to introduce a token-holding administration MCP solely for trust bootstrap.
Use npm CLI/UI for explicit human administration and Changesets/GitHub OIDC for releases.
Neither evaluated server replaces release approvals, package ownership, registry 2FA, or provenance.
