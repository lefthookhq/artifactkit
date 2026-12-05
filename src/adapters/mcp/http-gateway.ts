/**
 * `ToolGateway` over MCP's streamable HTTP transport, with credentials the host holds.
 *
 * The repo has no MCP client SDK dependency (its MCP server surface is hand-rolled JSON-RPC too), so
 * this is the small client the capability needs: `initialize`, `tools/list`, `tools/call`, over POST,
 * accepting either a JSON body or an SSE stream for the reply, carrying the session id the server
 * hands back. `fetch` is injected so tests run a fake server in-process and a Worker can pass its own.
 *
 * Credentials: `headers` is a closure called per request and its result goes into the request and
 * nowhere else. It is never put in an error message, a log line or a return value. Servers are named
 * by the host; a page can only name one the host registered AND its manifest allows.
 *
 * Failure vocabulary (what a page branches on): 401/403 is `needs_reauth`; a network failure, timeout,
 * 429 or 5xx is `server_unavailable` and retryable; a JSON-RPC "invalid params" is `bad_request`;
 * anything else is `upstream_error`. A tool that ran and reported failure is NOT an error here: it is
 * a result with `isError`, and the capability module turns it into `tool_error`.
 */

import { McpFailure } from '../../domain/tools/tools.ts';
import type { GatewayCallOptions, GatewayResult, GatewayTool, ToolGateway } from '../../ports/index.ts';

export interface HttpServerConfig {
  readonly url: string;
  /** Per-request headers, typically `Authorization`. Read fresh each time so a refreshed token is picked up. */
  readonly headers?: () => Record<string, string> | Promise<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface HttpToolGatewayOptions {
  readonly servers: Readonly<Record<string, HttpServerConfig>>;
  readonly fetch?: typeof fetch;
  readonly clientName?: string;
}

const PROTOCOL = '2025-06-18';
const MAX_PAGES = 20;

/** Internal: the server forgot our session; `rpc` re-establishes it once. Never reaches a caller. */
class SessionLost extends McpFailure {}

interface Rpc { jsonrpc: '2.0'; id?: number; result?: unknown; error?: { code: number; message: string } }

export function createHttpToolGateway(options: HttpToolGatewayOptions): ToolGateway {
  const doFetch = options.fetch ?? globalThis.fetch;
  const sessions = new Map<string, { id: string | null; ready: Promise<void> | null }>();
  let counter = 0;

  const configOf = (server: string): HttpServerConfig => {
    const config = Object.hasOwn(options.servers, server) ? options.servers[server] : undefined;
    if (!config) throw new McpFailure('server_not_connected', `No server named "${server}" is registered on this host`, { server });
    return config;
  };

  async function post(server: string, config: HttpServerConfig, body: unknown, call: GatewayCallOptions | undefined, expectReply: boolean): Promise<Rpc | null> {
    const session = sessions.get(server);
    const timeout = AbortSignal.timeout(config.timeoutMs ?? 30_000);
    const signal = call?.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await doFetch(config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL,
          ...(session?.id ? { 'mcp-session-id': session.id } : {}),
          ...((await config.headers?.()) ?? {}),
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (call?.signal?.aborted) throw new McpFailure('cancelled', 'The call was cancelled', { server });
      throw new McpFailure('server_unavailable', `${server} could not be reached (${(error as Error).name === 'TimeoutError' ? 'timed out' : 'network error'})`, { server });
    }
    const sid = response.headers.get('mcp-session-id');
    if (sid && session) session.id = sid;

    if (response.status === 401 || response.status === 403) throw new McpFailure('needs_reauth', `${server} refused the host's credentials; reconnect it`, { server });
    if (response.status === 404 && session?.id) {
      // The server forgot the session: start over once, the caller retries through `rpc`.
      session.id = null;
      session.ready = null;
      throw new SessionLost('server_unavailable', `${server} dropped the session`, { server, retryable: true });
    }
    if (response.status === 429 || response.status >= 500) {
      const after = Number(response.headers.get('retry-after'));
      throw new McpFailure('server_unavailable', `${server} answered ${response.status}`, { server, ...(Number.isFinite(after) && after > 0 ? { retryAfterMs: Math.min(after, 60) * 1000 } : {}) });
    }
    if (!response.ok) throw new McpFailure('upstream_error', `${server} answered ${response.status}`, { server });
    if (!expectReply) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const text = await response.text();
    const type = response.headers.get('content-type') ?? '';
    const wantedId = (body as { id?: number }).id;
    let messages: Rpc[];
    if (type.includes('text/event-stream')) {
      messages = text.split(/\r?\n\r?\n/).flatMap((frame) => {
        const data = frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (!data) return [];
        try { return [JSON.parse(data) as Rpc]; } catch { return []; }
      });
    } else {
      try { messages = [JSON.parse(text) as Rpc]; } catch { throw new McpFailure('upstream_error', `${server} sent a reply that is not JSON`, { server }); }
    }
    const reply = messages.find((m) => m.id === wantedId);
    if (!reply) throw new McpFailure('upstream_error', `${server} sent no reply to the request`, { server });
    return reply;
  }

  async function ensureSession(server: string, config: HttpServerConfig, call?: GatewayCallOptions): Promise<void> {
    let session = sessions.get(server);
    if (!session) sessions.set(server, (session = { id: null, ready: null }));
    const s = session;
    s.ready ??= (async () => {
      const reply = await post(server, config, {
        jsonrpc: '2.0', id: ++counter, method: 'initialize',
        params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: options.clientName ?? 'artifactkit', version: '0.1.0' } },
      }, call, true);
      if (reply?.error) throw new McpFailure('upstream_error', `${server} refused to initialize`, { server });
      await post(server, config, { jsonrpc: '2.0', method: 'notifications/initialized' }, call, false);
    })();
    try {
      await s.ready;
    } catch (error) {
      s.ready = null;
      throw error;
    }
  }

  async function rpc<T>(server: string, method: string, params: unknown, call?: GatewayCallOptions): Promise<T> {
    const config = configOf(server);
    for (let attempt = 0; ; attempt++) {
      try {
        await ensureSession(server, config, call);
        const reply = await post(server, config, { jsonrpc: '2.0', id: ++counter, method, params }, call, true);
        if (reply?.error) {
          const bad = reply.error.code === -32602 || reply.error.code === -32601;
          throw new McpFailure(bad ? 'bad_request' : 'upstream_error', `${server}: ${reply.error.message.slice(0, 300)}`, { server });
        }
        return reply?.result as T;
      } catch (error) {
        // The one transparent retry: a forgotten session is re-established, nothing else is repeated.
        if (attempt === 0 && error instanceof SessionLost) continue;
        throw error;
      }
    }
  }

  return {
    servers: () => Object.keys(options.servers),

    async listTools(server, call) {
      const tools: GatewayTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await rpc<{ tools?: GatewayTool[]; nextCursor?: string }>(server, 'tools/list', cursor ? { cursor } : {}, call);
        for (const t of result.tools ?? []) {
          tools.push({
            name: t.name,
            description: typeof t.description === 'string' ? t.description : '',
            inputSchema: t.inputSchema ?? { type: 'object' },
            ...(t.outputSchema === undefined ? {} : { outputSchema: t.outputSchema }),
            ...(t.annotations ? { annotations: { ...(typeof t.annotations.readOnlyHint === 'boolean' ? { readOnlyHint: t.annotations.readOnlyHint } : {}), ...(typeof t.annotations.destructiveHint === 'boolean' ? { destructiveHint: t.annotations.destructiveHint } : {}) } } : {}),
          });
        }
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      return tools;
    },

    async callTool(server, tool, input, call): Promise<GatewayResult> {
      const result = await rpc<{ content?: unknown[]; structuredContent?: unknown; isError?: boolean }>(server, 'tools/call', { name: tool, arguments: input }, call);
      return { content: result.content ?? [], ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }), isError: result.isError === true };
    },
  };
}
