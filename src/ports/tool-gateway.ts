/**
 * The tools behind the `mcp` capability (ADR 0005 §7): named MCP servers the HOST registered.
 *
 * Credentials live inside the gateway implementation and nowhere else. The page never sees a token,
 * the chrome never sees one, and no method here returns one. That is also the stated difference from
 * Claude: there, calls run with the viewer's own connector credentials; here they run with whatever the
 * host configured for the server, so the capability is owner-scoped and a page that declares it is
 * never public.
 *
 * The gateway does not know about manifests or levels. It lists and calls what the host registered; the
 * capability module decides what a given page and viewer may reach. Failures are `McpFailure`s
 * (domain/mcp) so the codes a page branches on are decided in one place.
 */

export interface GatewayTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
  /** Advisory and unverified: the server's own description of itself. */
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
}

export interface GatewayResult {
  readonly content: readonly unknown[];
  readonly structuredContent?: unknown;
  /** The server was reachable and reported the tool failed. */
  readonly isError: boolean;
}

export interface GatewayCallOptions {
  readonly signal?: AbortSignal;
}

export interface ToolGateway {
  /** Names the host registered. The module intersects a page's manifest with this. */
  servers(): readonly string[];
  /** `server_not_connected` for a name the host did not register; `needs_reauth` / `server_unavailable` as they arise. */
  listTools(server: string, options?: GatewayCallOptions): Promise<readonly GatewayTool[]>;
  callTool(server: string, tool: string, input: Readonly<Record<string, unknown>>, options?: GatewayCallOptions): Promise<GatewayResult>;
}
