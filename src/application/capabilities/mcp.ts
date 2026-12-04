/**
 * `mcp` on the server: the page's manifest, enforced, in front of a `ToolGateway` (ADR 0007 §7).
 *
 * The manifest is read from the artifact's STORED declaration, never from the call, so a page cannot
 * widen it. It is checked on every `callTool`, on `describeTool` and on `listTools` (which shows only
 * what the manifest allows). A server or tool outside it is `not_in_manifest`; one the viewer's level
 * may not use is `blocked_by_policy`; a gateway failure keeps its own code and its retry hint.
 *
 * Stated difference from Claude: calls run with credentials the HOST holds for servers the owner
 * declared, not the viewer's connector credentials, so a viewer can reach what the owner can. That is
 * why a server defaults to `admin` and may be opened to `interact`, never below, and why a page that
 * declares `mcp` can never be shared by public link (enforced in the domain, not here).
 *
 * Tokens never pass through this module: the gateway holds them and nothing it returns carries one.
 * Not served: `host:` servers (no bridge to a viewer's device), per-viewer connector selection, the
 * answered file-argument route (`fileArgs` is absent) and Claude's own artifact servers.
 */

import { invalid } from '../../domain/errors.ts';
import { atLeast } from '../../domain/level/level.ts';
import { MAX_INPUT_BYTES, McpFailure, allowedTool, mcpServersOf, payloadOf, type McpManifestServer } from '../../domain/tools/tools.ts';
import { validateJson } from '../../domain/room/room.ts';
import type { GatewayTool, ToolGateway } from '../../ports/index.ts';
import { fail, type CapFailureInfo } from './failure.ts';
import type { CapabilityContext, CapabilityModule } from './types.ts';

const TOOLS_TTL_MS = 60_000;

/** A gateway failure, with the code a page branches on. */
function relay(error: unknown): never {
  if (error instanceof McpFailure) {
    const info: Omit<CapFailureInfo, 'code'> = {
      ...(error.server ? { server: error.server } : {}),
      ...(error.retryable ? { retryable: true } : {}),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      ...(error.result === undefined ? {} : { result: error.result }),
    };
    throw fail(error.code, error.message, info);
  }
  // A failure the gateway did not classify says nothing a page should see: it is the upstream's.
  throw fail('upstream_error', 'The tool server failed');
}

export function createMcpModule(gateway: ToolGateway): CapabilityModule {
  const cache = new Map<string, { at: number; tools: readonly GatewayTool[] }>();

  /** A server's tools, from a short-lived cache unless `fresh` (listing reports the server's CURRENT state). */
  const toolsOf = async (ctx: CapabilityContext, server: string, fresh = false): Promise<readonly GatewayTool[]> => {
    const key = `${ctx.artifactId}|${server}`;
    const nowMs = ctx.deps.runtime.now().getTime();
    const hit = cache.get(key);
    if (!fresh && hit && nowMs - hit.at < TOOLS_TTL_MS) return hit.tools;
    const tools = await gateway.listTools(server).catch(relay);
    cache.set(key, { at: nowMs, tools });
    return tools;
  };

  /** Manifest first, then level: an unlisted tool is never revealed as "exists but blocked". */
  const authorise = (ctx: CapabilityContext, server: unknown, tool: unknown): McpManifestServer => {
    if (typeof server !== 'string' || typeof tool !== 'string') throw fail('bad_request', 'server and tool are strings');
    const entry = allowedTool(ctx.config, server, tool);
    if (!entry) throw fail('not_in_manifest', `"${server}" / "${tool}" is outside this page's manifest`, { server });
    if (!atLeast(ctx.level, entry.level)) throw fail('blocked_by_policy', `This viewer may not use ${server}`, { server });
    return entry;
  };

  return {
    name: 'mcp',

    async call(ctx, op, args) {
      if (!ctx.principal) throw fail('not_granted', 'Tools are for signed-in viewers');
      const registered = new Set(gateway.servers());

      switch (op) {
        case 'listTools': {
          const only = typeof args.server === 'string' ? args.server : undefined;
          const servers = [];
          for (const entry of mcpServersOf(ctx.config)) {
            if (only !== undefined && entry.server !== only) continue;
            if (!registered.has(entry.server) || !atLeast(ctx.level, entry.level)) continue;
            try {
              const listed = await toolsOf(ctx, entry.server, true);
              servers.push({
                server: entry.server,
                authStatus: 'connected',
                tools: listed.filter((t) => entry.tools.includes(t.name)).map((t) => ({ name: t.name, description: t.description, ...(t.annotations ? { annotations: t.annotations } : {}) })),
              });
            } catch (error) {
              const code = (error as { detail?: { cap?: { code?: string } } }).detail?.cap?.code;
              // Listing never asks and never fails the page: a server we cannot read right now lists from the manifest alone.
              servers.push({
                server: entry.server,
                authStatus: code === 'needs_reauth' ? 'needs_reauth' : 'unknown',
                tools: code === 'needs_reauth' ? [] : entry.tools.map((name) => ({ name, description: '' })),
              });
            }
          }
          return { servers };
        }

        case 'describeTool': {
          authorise(ctx, args.server, args.tool);
          const listed = await toolsOf(ctx, args.server as string);
          const tool = listed.find((t) => t.name === args.tool);
          if (!tool) throw fail('bad_request', 'The server does not list that tool (any more)', { server: args.server as string });
          return {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          };
        }

        case 'callTool': {
          authorise(ctx, args.server, args.tool);
          const server = args.server as string;
          if (!registered.has(server)) throw fail('server_not_connected', `${server} is not connected on this host`, { server });
          let input: Record<string, unknown> = {};
          if (args.input !== undefined && args.input !== null) {
            try {
              input = validateJson(args.input, MAX_INPUT_BYTES, 'input') as Record<string, unknown>;
            } catch (error) {
              throw fail('bad_request', error instanceof Error ? error.message : 'input is not plain JSON');
            }
            if (typeof input !== 'object' || Array.isArray(input)) throw fail('bad_request', 'input is an object of arguments');
          }
          const result = await gateway.callTool(server, args.tool as string, input).catch(relay);
          if (result.isError) {
            const envelope = { content: result.content, ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }), isError: true };
            const text = result.content.find((b): b is { text: string } => typeof b === 'object' && b !== null && typeof (b as { text?: unknown }).text === 'string');
            throw fail('tool_error', text?.text.slice(0, 500) ?? 'The tool reported an error', { server, result: envelope });
          }
          const payload = payloadOf(result);
          return { content: result.content, ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }), ...(payload === undefined ? {} : { payload }) };
        }

        default:
          throw invalid(`mcp has no operation "${op}"`);
      }
    },
  };
}
