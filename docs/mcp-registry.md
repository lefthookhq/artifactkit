# MCP Registry listing

ArtifactKit is shared HTML artifacts for agents and people. Publish, version and share a
page from an MCP client, then pick up the same artifact from another agent or share it
with a teammate. Use ArtifactKit Cloud or run the open-source kit on your own domain.

- Hosted endpoint: `https://mcp.artifactkit.dev/mcp` (Streamable HTTP and OAuth)
- [Hosted setup and sign-in](https://artifactkit.dev/docs/cloud/)
- [Source and self-hosting](https://github.com/lefthookhq/artifactkit)
- [Privacy](https://artifactkit.dev/privacy/)

The root `server.json` describes the hosted endpoint. Its version tracks the public MCP
listing and can move independently of `@artifactkitdev/core`. Use a PR to update the
manifest and increment its version when the listing changes.

After merging the reviewed manifest, dispatch **Publish MCP Registry listing** from
`main`. The workflow checks the official publisher's pinned checksum and uses GitHub
OIDC. It publishes the metadata for the hosted URL. Check the exact registry name and
version in the [public registry response](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.lefthookhq%2Fartifactkit).
