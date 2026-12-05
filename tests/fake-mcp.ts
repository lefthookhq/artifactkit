/**
 * A fake MCP server speaking streamable HTTP, in process, as a `fetch`. It is the other end of the
 * gateway in every test, so the real client code (handshake, sessions, SSE replies, pagination) runs.
 */

export interface FakeTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  /** The result for a call; throw to make the server answer with a JSON-RPC error. */
  run?: (args: Record<string, unknown>, headers: Record<string, string>) => unknown | Promise<unknown>;
}

export interface FakeMcp {
  fetch: typeof fetch;
  readonly log: { method: string; tool?: string; args?: unknown; headers: Record<string, string>; session: string | null }[];
  /** Behaviour switches a test flips. */
  mode: { sse: boolean; status?: number; retryAfter?: number; network?: boolean; dropSessionOnce?: boolean; pageSize?: number; hang?: boolean };
  sessions: number;
}

const text = (t: string) => ({ content: [{ type: 'text', text: t }] });

export function fakeMcp(tools: FakeTool[], options: { token?: string } = {}): FakeMcp {
  const log: FakeMcp['log'] = [];
  const self: FakeMcp = { fetch: undefined as never, log, mode: { sse: false }, sessions: 0 };
  let valid = new Set<string>();

  self.fetch = (async (_url: string, init: RequestInit) => {
    const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = JSON.parse(String(init.body)) as { id?: number; method: string; params?: Record<string, unknown> };
    log.push({ method: body.method, ...(body.method === 'tools/call' ? { tool: String(body.params?.name), args: body.params?.arguments } : {}), headers, session: headers['mcp-session-id'] ?? null });
    if (self.mode.network) throw new TypeError('fetch failed');
    if (self.mode.hang) {
      // A real fetch waiting on a socket keeps the event loop alive; a bare pending promise does not.
      // `AbortSignal.timeout` timers are unref'd, so without a ref'd handle here the process finds nothing
      // left to wait for and the test runner cancels the test ("event loop has already resolved"), which
      // is what Node 22 does and Node 24 happened to tolerate. Hold one until the request is aborted.
      await new Promise((_, reject) => {
        const hold = setInterval(() => {}, 1 << 30);
        init.signal?.addEventListener('abort', () => { clearInterval(hold); reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')); }, { once: true });
      });
    }
    if (options.token && headers.authorization !== `Bearer ${options.token}`) return new Response('no', { status: 401 });
    if (self.mode.status) return new Response('x', { status: self.mode.status, headers: self.mode.retryAfter ? { 'retry-after': String(self.mode.retryAfter) } : {} });

    const reply = (result: unknown, extra: Record<string, string> = {}) => {
      const payload = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
      return self.mode.sse
        ? new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\nevent: message\ndata: ${payload}\n\n`, { headers: { 'content-type': 'text/event-stream', ...extra } })
        : new Response(payload, { headers: { 'content-type': 'application/json', ...extra } });
    };
    const rpcError = (code: number, message: string) => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code, message } }), { headers: { 'content-type': 'application/json' } });

    if (body.method === 'initialize') {
      const id = `sess-${++self.sessions}`;
      valid = new Set([...valid, id]);
      return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }, { 'mcp-session-id': id });
    }
    if (self.mode.dropSessionOnce) {
      self.mode.dropSessionOnce = false;
      valid.clear();
    }
    if (headers['mcp-session-id'] && !valid.has(headers['mcp-session-id'])) return new Response('gone', { status: 404 });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method === 'tools/list') {
      const size = self.mode.pageSize ?? tools.length;
      const from = Number(body.params?.cursor ?? 0);
      const page = tools.slice(from, from + size);
      return reply({ tools: page.map(({ run: _r, ...t }) => ({ inputSchema: { type: 'object' }, description: '', ...t })), ...(from + size < tools.length ? { nextCursor: String(from + size) } : {}) });
    }
    if (body.method === 'tools/call') {
      const tool = tools.find((t) => t.name === body.params?.name);
      if (!tool) return rpcError(-32602, `Unknown tool: ${String(body.params?.name)}`);
      try {
        const out = tool.run ? await tool.run((body.params?.arguments ?? {}) as Record<string, unknown>, headers) : text('ok');
        return reply(typeof out === 'string' ? text(out) : out);
      } catch (error) {
        return rpcError(-32000, (error as Error).message);
      }
    }
    return rpcError(-32601, 'Method not found');
  }) as unknown as typeof fetch;
  return self;
}

export { text as textResult };
