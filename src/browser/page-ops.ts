/**
 * What an artifact page may ask the chrome for, and what a message from it may carry.
 *
 * The page is untrusted: it can post ANY `artifactkit.cap` message, not only the ones its own
 * namespaces (`claude.use('db')`, `claude.use('assets')`, ...) send. A provider is therefore never
 * allowed to be the only thing between a raw message and the server. The capability host consults this
 * table first, so an operation the page's namespace does not define (a server module's helper, the
 * chrome's own consent write, a stream op sent as a plain call) is refused before any provider or
 * request exists for it.
 *
 * The table is the page contract, read off the namespaces in `compat.ts` and `namespaces/`. Adding a
 * page-facing operation to a namespace means adding it here; forgetting is a refusal, never an opening.
 */

export interface PageOps {
  /** Request/reply operations. */
  readonly call: readonly string[];
  /** Stream operations (`subscribe: true`). */
  readonly subscribe?: readonly string[];
}

export const PAGE_OPS: Readonly<Record<string, PageOps>> = {
  user: { call: ['isOwner', 'canEdit', 'can', 'me', 'id', 'profiles', 'name', 'avatarUrl', 'search', 'email'] },
  db: { call: ['get', 'query', 'set', 'update', 'delete', 'acquire'], subscribe: ['watchDoc', 'watchQuery'] },
  // `edit` and `sync` exist on the server only to say "not served"; the page never sends them.
  artifact: { call: ['publish'] },
  // `record` is the chrome's own write after its dialog. It is deliberately absent: a page that could
  // send it could fabricate a consent the viewer never gave.
  permissions: { call: ['state', 'request', 'manage'] },
  downloads: { call: ['save'] },
  comments: {
    call: ['openComposer', 'anchorFor', 'create', 'reply', 'resolve', 'customAnchors.compose', 'customAnchors.open', 'customAnchors.placed', 'customAnchors.exitMode'],
    subscribe: ['customAnchors'],
  },
  assets: { call: ['upload', 'list', 'delete', 'read'] },
  files: { call: ['list', 'read', 'download'] },
  room: { call: ['join', 'leave', 'presence', 'emit'], subscribe: ['stream'] },
  sample: { call: ['toolResult', 'limits'], subscribe: ['run'] },
  mcp: { call: ['listTools', 'describeTool', 'invalidate'], subscribe: ['call', 'watch'] },
  dictation: { call: ['available', 'start', 'stop'], subscribe: ['events'] },
  storage: { call: ['get', 'set', 'delete', 'list'] },
};

export interface ArgsLimits {
  /** Nesting past this is refused (it is also how a cycle is caught). */
  readonly maxDepth: number;
  /** Values visited, counting repeats, so a shared sub-object cannot be used to multiply the work. */
  readonly maxNodes: number;
  /** Characters of text plus bytes of binary. The largest honest call is a 20 MiB asset upload. */
  readonly maxBytes: number;
}

export const ARGS_LIMITS: ArgsLimits = { maxDepth: 32, maxNodes: 250_000, maxBytes: 64 * 1024 * 1024 };

export interface ArgsRefusal {
  readonly code: 'invalid' | 'resource_exhausted';
  readonly message: string;
}

const tag = (value: object): string => Object.prototype.toString.call(value);

/**
 * Is this a bounded tree of plain data? Walks without recursion. Binary values count by size without
 * being read, so a large upload costs nothing here. Returns null when fine, else the refusal.
 */
export function inspectArgs(args: unknown, limits: ArgsLimits = ARGS_LIMITS): ArgsRefusal | null {
  let nodes = 0;
  let bytes = 0;
  const stack: { value: unknown; depth: number }[] = [{ value: args, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop() as { value: unknown; depth: number };
    if (++nodes > limits.maxNodes) return { code: 'resource_exhausted', message: `The arguments hold more than ${limits.maxNodes} values` };
    if (depth > limits.maxDepth) return { code: 'invalid', message: `The arguments nest deeper than ${limits.maxDepth} levels` };
    switch (typeof value) {
      case 'string':
        bytes += value.length;
        break;
      case 'bigint':
      case 'function':
      case 'symbol':
        return { code: 'invalid', message: `The arguments contain a ${typeof value}, which cannot be sent` };
      case 'object': {
        if (value === null) break;
        const kind = tag(value);
        if (kind === '[object ArrayBuffer]' || kind === '[object SharedArrayBuffer]') {
          bytes += (value as ArrayBuffer).byteLength;
        } else if (ArrayBuffer.isView(value)) {
          bytes += value.byteLength;
        } else if (typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function' && typeof (value as { size?: unknown }).size === 'number') {
          bytes += (value as { size: number }).size; // a Blob or File: sized, never read
        } else if (Array.isArray(value)) {
          for (const item of value) stack.push({ value: item, depth: depth + 1 });
        } else {
          for (const key of Object.keys(value)) {
            bytes += key.length;
            stack.push({ value: (value as Record<string, unknown>)[key], depth: depth + 1 });
          }
        }
        break;
      }
      default:
        break;
    }
    if (bytes > limits.maxBytes) return { code: 'resource_exhausted', message: `The arguments are larger than ${limits.maxBytes} bytes` };
  }
  return null;
}
