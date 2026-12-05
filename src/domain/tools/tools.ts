/**
 * `mcp`: the rules for calling tools on servers the host registered (ADR 0007 §7).
 *
 * The page's manifest is an ALLOWLIST: `{servers: [{server, tools: [...]}]}`. It is checked on every
 * call, on `describeTool` and on `listTools`, never trusted from the page (a page never even sends it:
 * the host reads it from the artifact's stored declaration). Pure: no clock, no I/O.
 *
 * Credentials are the host's and are not in here at all. The domain only names the failure vocabulary
 * a page branches on and the retry hints it may act on.
 */

import { invalid } from '../errors.ts';
import type { Level } from '../level/level.ts';

export const MCP_ERROR_CODES = [
  'needs_reauth', 'server_not_connected', 'selection_required', 'server_not_found', 'server_unavailable', 'not_in_manifest',
  'blocked_by_policy', 'self_only', 'approval_required', 'tool_error', 'bad_request', 'cancelled', 'rate_limited', 'upstream_error',
  'not_granted', 'capability_disabled', 'capability_removed', 'transform_error', 'consent_required', 'user_changed',
] as const;
export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

export const isMcpErrorCode = (value: unknown): value is McpErrorCode => typeof value === 'string' && (MCP_ERROR_CODES as readonly string[]).includes(value);

/** Codes for which repeating the call unattended may succeed, stamped by the layer that produced them. */
export const RETRYABLE: ReadonlySet<McpErrorCode> = new Set(['server_unavailable', 'rate_limited']);

export class McpFailure extends Error {
  readonly code: McpErrorCode;
  readonly server: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  /** On `tool_error`: the whole result envelope the tool returned. */
  readonly result: unknown;
  constructor(code: McpErrorCode, message: string, extra: { server?: string; retryable?: boolean; retryAfterMs?: number; result?: unknown } = {}) {
    super(message);
    this.name = 'McpFailure';
    this.code = code;
    this.server = extra.server;
    this.retryable = extra.retryable ?? RETRYABLE.has(code);
    this.retryAfterMs = extra.retryAfterMs;
    this.result = extra.result;
  }
}

export const MAX_SERVERS = 16;
export const MAX_TOOLS_PER_SERVER = 128;
/** `input` of a call, UTF-8 bytes of its JSON text: the contract's "1 MiB input limit". */
export const MAX_INPUT_BYTES = 1024 * 1024;
export const MAX_WATCHES = 64;
/** `refetchInterval` is clamped to this floor. */
export const MIN_REFETCH_MS = 30_000;
export const MAX_STALE_MS = 300_000;
export const MAX_GC_MS = 86_400_000;
export const DEFAULT_GC_MS = 300_000;

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
/** Names that would collide with an Object.prototype member on a page's server handle. */
const RESERVED_TOOL = new Set(['then', 'toJSON']);

export type McpServerLevel = Extract<Level, 'interact' | 'admin'>;

export interface McpManifestServer {
  readonly server: string;
  readonly tools: readonly string[];
  /** The lowest level that may use this server's tools. Default `admin`: these tools run with the OWNER's credentials. */
  readonly level: McpServerLevel;
}
export interface McpConfig {
  readonly servers: readonly McpManifestServer[];
}

/**
 * `capabilities: { mcp: { servers: [{ server: "Calendar", tools: ["list_events"] }] } }`.
 *
 * `level` is this kit's addition: Claude calls connectors with the VIEWER's credentials, so any viewer
 * can only do what they could do themselves. Here the credentials are the owner's, so who may spend
 * them is a publish-time decision and defaults to editors and above. `host:` servers (a server on the
 * viewer's own device) are a Claude-app feature this kit has no bridge for, and are refused.
 */
export function validateMcpConfig(config: unknown): Record<string, unknown> {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw invalid('capabilities.mcp is an object like { "servers": [{ "server": "Name", "tools": ["tool"] }] }');
  for (const key of Object.keys(config)) {
    if (key !== 'servers') throw invalid(`capabilities.mcp has an unknown option "${key}". Options: servers.`);
  }
  const servers = (config as { servers?: unknown }).servers;
  if (!Array.isArray(servers) || servers.length === 0) {
    throw invalid('capabilities.mcp.servers is a non-empty list of { server, tools }: the page may call only what it lists (name the servers the host registered)');
  }
  if (servers.length > MAX_SERVERS) throw invalid(`capabilities.mcp.servers lists at most ${MAX_SERVERS} servers`);
  const seen = new Set<string>();
  const out = servers.map((raw, i): McpManifestServer => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid(`capabilities.mcp.servers[${i}] is { server, tools }`);
    const entry = raw as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (key !== 'server' && key !== 'tools' && key !== 'level') throw invalid(`capabilities.mcp.servers[${i}] has an unknown field "${key}". Fields: server, tools, level.`);
    }
    if (typeof entry.server !== 'string') throw invalid(`capabilities.mcp.servers[${i}].server is the server's name`);
    if (entry.server.startsWith('host:')) throw invalid(`capabilities.mcp.servers[${i}]: "host:" servers run on the viewer's device through the Claude app; this kit has no host bridge`);
    if (!SERVER_NAME.test(entry.server)) throw invalid(`capabilities.mcp.servers[${i}].server "${entry.server.slice(0, 40)}" is 1-64 of letters, digits, space, _ . -`);
    if (seen.has(entry.server)) throw invalid(`capabilities.mcp.servers lists "${entry.server}" twice`);
    seen.add(entry.server);
    if (!Array.isArray(entry.tools) || entry.tools.length === 0) throw invalid(`capabilities.mcp.servers[${i}].tools is the non-empty list of tool names the page may call`);
    if (entry.tools.length > MAX_TOOLS_PER_SERVER) throw invalid(`capabilities.mcp.servers[${i}].tools lists at most ${MAX_TOOLS_PER_SERVER} tools`);
    const tools = [...new Set(entry.tools.map((t) => {
      if (typeof t !== 'string' || !TOOL_NAME.test(t) || RESERVED_TOOL.has(t) || t in Object.prototype) {
        throw invalid(`capabilities.mcp.servers[${i}].tools has "${String(t).slice(0, 40)}", which is not a usable tool name`);
      }
      return t;
    }))];
    const level = entry.level ?? 'admin';
    if (level !== 'interact' && level !== 'admin') throw invalid(`capabilities.mcp.servers[${i}].level is "interact" or "admin" (default admin); a viewer never spends the owner's credentials`);
    return { server: entry.server, tools, level };
  });
  return { servers: out };
}

export function mcpServersOf(config: Record<string, unknown> | undefined): readonly McpManifestServer[] {
  return ((config?.servers as McpManifestServer[] | undefined) ?? []);
}

/** The allowlist check, on EVERY call. A server or tool outside the declaration is `not_in_manifest`. */
export function allowedTool(config: Record<string, unknown> | undefined, server: string, tool: string): McpManifestServer | null {
  const entry = mcpServersOf(config).find((s) => s.server === server);
  return entry && entry.tools.includes(tool) ? entry : null;
}

/** Order-insensitive identity of a call, so `{a:1,b:2}` and `{b:2,a:1}` share one cache entry. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
}

/** `structuredContent`, else the first text block parsed as JSON when it parses, else that text verbatim. */
export function payloadOf(result: { content?: readonly unknown[]; structuredContent?: unknown }): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = (result.content ?? []).find((b): b is { type: 'text'; text: string } => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string');
  if (!text) return undefined;
  try {
    return JSON.parse(text.text);
  } catch {
    return text.text;
  }
}
