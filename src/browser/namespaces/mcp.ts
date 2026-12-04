/**
 * `claude.use("mcp")` in the page (ADR 0005 §7): `callTool`, `watchTool`, `invalidate`, `listTools`,
 * `server`, `describeTool`.
 *
 * The page holds no token and no URL; each call is a message to the chrome, which holds the cache,
 * the poll timers and the (optional) per-server consent, and the server, which holds the manifest and
 * the credentials. What this file adds is the contract's call shapes and error vocabulary, and the
 * cheap checks (`bad_request` for a malformed call) that save a round trip.
 *
 * A one-shot call rides a short-lived subscription rather than a request/reply, because the capability
 * channel gives a request ten seconds and a tool can take longer; the result arrives as one event and
 * the subscription ends, and aborting the call is unsubscribing. `watchTool` is a subscription that
 * stays open; the chrome re-delivers cached data, polls on `refetchInterval` and coalesces N watchers
 * of one identity into one fetch.
 *
 * Differences from Claude, also in docs/capabilities.md: calls run with the HOST's credentials for the
 * servers the owner declared; `host:` servers, per-viewer connector selection, file arguments
 * (`fileArgs` is absent) and Claude's own artifact servers are not served.
 */

import { MAX_INPUT_BYTES, isMcpErrorCode, type McpErrorCode } from '../../domain/tools/tools.ts';
import type { CapBridge } from '../cap-bridge.ts';

interface McpError {
  code: McpErrorCode;
  server?: string;
  message: string;
  retryable?: true;
  retryAfterMs?: number;
  result?: unknown;
}

type ContentBlock = { type: string; [k: string]: unknown };
interface CallToolResult { content: ContentBlock[]; structuredContent?: unknown; payload?: unknown; cache?: { storedAt: number; revalidating: boolean } }
interface ToolInfo { name: string; description: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }
interface ToolDescription extends ToolInfo { inputSchema: unknown; outputSchema?: unknown }
type AuthStatus = 'connected' | 'needs_reauth' | 'unknown';
interface ServerInfo { server: string; kind?: 'connector' | 'artifact'; authStatus: AuthStatus; tools: ToolInfo[] }
interface ListToolsResult { servers: ServerInfo[]; fileArgs?: boolean }
type WatchEvent = { type: 'data'; result: CallToolResult } | { type: 'error'; error: McpError };

const RESERVED = new Set(['then', 'toJSON']);

function toMcpError(error: unknown, server?: string): McpError {
  const e = error as { code?: unknown; message?: unknown; detail?: Record<string, unknown> } | null;
  const message = typeof e?.message === 'string' ? e.message : 'The call failed';
  const detail = e?.detail ?? {};
  let code: McpErrorCode;
  if (isMcpErrorCode(e?.code)) code = e.code;
  else if (e?.code === 'forbidden') code = 'not_granted';
  else if (e?.code === 'resource_exhausted') code = 'bad_request';
  else code = 'upstream_error';
  const srv = typeof detail.server === 'string' ? detail.server : server;
  return {
    code,
    ...(srv ? { server: srv } : {}),
    message,
    ...(detail.retryable === true ? { retryable: true as const } : {}),
    ...(typeof detail.retryAfterMs === 'number' ? { retryAfterMs: detail.retryAfterMs } : {}),
    ...(detail.result === undefined ? {} : { result: detail.result }),
  };
}

const bad = (message: string): McpError => ({ code: 'bad_request', message });

/** Plain JSON only: Map, Set, Date, typed arrays, BigInt and functions are a page bug. */
function plainJson(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((v) => plainJson(v, depth + 1));
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(value as object).every((v) => plainJson(v, depth + 1));
  }
  return false;
}

function checkInput(input: unknown): McpError | null {
  if (input === undefined || input === null) return null;
  if (!plainJson(input)) return bad('input must be plain JSON (no Map, Set, Date, typed arrays or BigInt)');
  if (new TextEncoder().encode(JSON.stringify(input)).length > MAX_INPUT_BYTES) return bad(`input is over ${MAX_INPUT_BYTES} bytes`);
  return null;
}

const isSignal = (v: unknown): v is AbortSignal => typeof v === 'object' && v !== null && typeof (v as AbortSignal).aborted === 'boolean' && typeof (v as AbortSignal).addEventListener === 'function';

export function createMcpNamespace(bridge: CapBridge) {
  const callOnce = (server: unknown, tool: unknown, input: unknown, options: unknown): Promise<CallToolResult> =>
    new Promise((resolve, reject) => {
      if (typeof server !== 'string' || typeof tool !== 'string') return reject(bad('server and tool are strings'));
      const inputError = checkInput(input);
      if (inputError) return reject(inputError);
      const o = (typeof options === 'object' && options !== null ? options : {}) as { cache?: unknown; signal?: unknown };
      if (o.signal !== undefined && !isSignal(o.signal)) return reject(bad('signal must be an AbortSignal'));
      const signal = o.signal as AbortSignal | undefined;
      if (signal?.aborted) return reject({ code: 'cancelled', message: 'The call was cancelled' } satisfies McpError);

      let settled = false;
      let stop: (() => void) | undefined;
      const onAbort = () => finish(() => reject({ code: 'cancelled', message: 'The call was cancelled', server } satisfies McpError));
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        stop?.();
        fn();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      stop = bridge.subscribe('mcp', 'call', { server, tool, input: input ?? null, ...(o.cache === undefined ? {} : { cache: o.cache }) }, {
        data: (value) => finish(() => resolve(value as CallToolResult)),
        error: (e) => finish(() => reject(toMcpError(e, server))),
        end: () => finish(() => reject({ code: 'upstream_error', message: 'The call ended without a result', server } satisfies McpError)),
      });
    });

  const callTool = (server: string, tool: string, input?: unknown, options?: unknown) => callOnce(server, tool, input, options);

  const watchTool = (server: string, tool: string, input: unknown, handler: (ev: never) => void, options?: { cache?: { staleTime?: number; gcTime?: number }; refetchInterval?: number }) => {
    if (typeof handler !== 'function') throw new TypeError('watchTool(server, tool, input, handler): handler must be a function');
    const deliver = (ev: WatchEvent) => { try { (handler as (ev: WatchEvent) => void)(ev); } catch (e) { try { globalThis.reportError?.(e); } catch { /* nothing */ } } };
    let active = true;
    let stop: (() => void) | undefined;
    const fail = (error: McpError) => queueMicrotask(() => active && deliver({ type: 'error', error }));
    if (typeof server !== 'string' || typeof tool !== 'string') {
      fail(bad('server and tool are strings'));
      return () => { active = false; };
    }
    const inputError = checkInput(input);
    if (inputError) {
      fail(inputError);
      return () => { active = false; };
    }
    // The first delivery arrives no earlier than a microtask after registration, so the unsubscribe is stored first.
    queueMicrotask(() => {
      if (!active) return;
      stop = bridge.subscribe('mcp', 'watch', { server, tool, input: input ?? null, options: { ...(options?.cache === undefined ? {} : { cache: options.cache }), ...(options?.refetchInterval === undefined ? {} : { refetchInterval: options.refetchInterval }) } }, {
        data: (value) => active && deliver(value as WatchEvent),
        error: (e) => active && deliver({ type: 'error', error: toMcpError(e, server) }),
      });
    });
    return () => {
      if (!active) return;
      active = false;
      stop?.();
    };
  };

  const call = async (op: string, args: Record<string, unknown>, server?: string): Promise<unknown> => {
    try {
      return await bridge.call('mcp', op, args);
    } catch (error) {
      throw toMcpError(error, server);
    }
  };

  const listTools = (server?: string) => call('listTools', server === undefined ? {} : { server }, server) as Promise<ListToolsResult>;

  const invalidate = async (server?: string, tool?: string, input?: unknown): Promise<void> => {
    if (input !== undefined && (server === undefined || tool === undefined)) throw bad('invalidate(server, tool, input): input requires server and tool');
    await call('invalidate', { ...(server === undefined ? {} : { server }), ...(tool === undefined ? {} : { tool }), ...(input === undefined ? {} : { input }) }, server);
  };

  const describeTool = (server: string, tool: string) => {
    if (typeof server !== 'string' || typeof tool !== 'string') return Promise.reject(bad('server and tool are strings'));
    return call('describeTool', { server, tool }, server) as Promise<ToolDescription>;
  };

  const serverHandle = async (name: string) => {
    if (typeof name !== 'string') throw bad('server(name): name is a string');
    const { servers } = await listTools(name);
    const found = servers.find((s) => s.server === name);
    if (!found || found.tools.length === 0) {
      throw { code: found?.authStatus === 'needs_reauth' ? 'needs_reauth' : 'server_not_connected', server: name, message: `${name} is not reachable from this view` } satisfies McpError;
    }
    const handle: Record<string, (input?: unknown, options?: unknown) => Promise<unknown>> = {};
    for (const t of found.tools) {
      if (RESERVED.has(t.name) || t.name in Object.prototype) continue;
      handle[t.name] = async (input, options) => {
        const result = await callOnce(name, t.name, input, options);
        return result.payload !== undefined ? result.payload : result;
      };
    }
    return Object.freeze(handle);
  };

  return Object.freeze({ callTool, watchTool, invalidate, listTools, server: serverHandle, describeTool });
}
