/**
 * Driving adapter: the MCP tool surface. Framework-free on purpose — `createArtifactTools` returns
 * plain specs and handlers, so it can be mounted on the official MCP SDK, on an existing internal
 * MCP server, or driven directly from a test.
 *
 * Ownership comes from the authenticated principal, never from an argument the model supplies.
 */

import {
  deleteArtifact,
  getArtifact,
  listArtifacts,
  publishArtifact,
  shareArtifact,
  unshareArtifact,
  updateArtifact,
  toCode,
  type Deps,
} from '../application/artifacts.ts';
import { DEFAULT_LIMITS, type Limits } from '../domain/policy/contract.ts';
import { DomainError } from '../domain/errors.ts';
import type { ArtifactMeta } from '../domain/artifact/artifact.ts';
import type { AuthPolicy, AuthContext, Principal } from './auth.ts';

export interface ToolSpec {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** JSON Schema, as MCP expects it. */
  readonly inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  readonly content: { readonly type: 'text'; readonly text: string }[];
  readonly isError?: boolean;
}

export interface ArtifactTools {
  readonly specs: readonly ToolSpec[];
  call(name: string, args: Record<string, unknown>, context?: AuthContext): Promise<ToolResult>;
}

export interface ToolOptions {
  readonly auth: AuthPolicy;
  readonly limits?: Limits;
  /** Public base URL used to build the links returned to the agent. */
  readonly baseUrl?: string;
}

const ARTIFACT_ID = { type: 'string', description: 'Artifact id, e.g. art_1a2b3c4d5e6f7g8h' } as const;

const SPECS: readonly ToolSpec[] = [
  {
    name: 'artifact_publish',
    title: 'Publish an artifact',
    description:
      'Publish one self-contained HTML page as a versioned artifact and return its id. Inline all CSS, ' +
      'JavaScript, images and fonts; libraries may load from a CDN allowlist. The page cannot make network ' +
      'calls at view time, so anything it shows must ship inside the file.',
    inputSchema: {
      type: 'object',
      required: ['title', 'html'],
      properties: {
        title: { type: 'string', description: 'Short human title (max 120 characters)' },
        html: { type: 'string', description: 'One complete HTML document' },
        description: { type: 'string', description: 'Optional one-line summary (max 500 characters)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_update',
    title: 'Update an artifact',
    description:
      'Add a new version. Pass either the whole new html or a list of ordered literal edits. ' +
      'expectedVersion is required: read the artifact first and pass the version you saw — a stale value is ' +
      'refused rather than overwriting someone else.',
    inputSchema: {
      type: 'object',
      required: ['id', 'expectedVersion'],
      properties: {
        id: ARTIFACT_ID,
        expectedVersion: { type: 'number', description: 'The version you read' },
        html: { type: 'string', description: 'Replacement document (omit when using edits)' },
        edits: {
          type: 'array',
          description: 'Ordered literal replacements; each oldStr must match exactly once',
          items: {
            type: 'object',
            required: ['oldStr', 'newStr'],
            properties: { oldStr: { type: 'string' }, newStr: { type: 'string' } },
            additionalProperties: false,
          },
        },
        title: { type: 'string' },
        description: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_get',
    title: 'Read an artifact',
    description: 'Return an artifact’s metadata and its HTML (current version, or a named one).',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: ARTIFACT_ID, version: { type: 'number', description: 'Defaults to current' } },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_list',
    title: 'List artifacts',
    description: 'List the artifacts you own, newest first.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Default 20, max 100' } },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_share',
    title: 'Share an artifact',
    description:
      'Return a public link that shows the current version to anyone, no login. Sharing twice returns the ' +
      'same link; rotate=true replaces it and kills the old one.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: ARTIFACT_ID, rotate: { type: 'boolean' } },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_unshare',
    title: 'Revoke a share link',
    description: 'Kill the artifact’s public link.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ARTIFACT_ID }, additionalProperties: false },
  },
  {
    name: 'artifact_delete',
    title: 'Delete an artifact',
    description: 'Delete an artifact, every version of it, and its share link. Irreversible.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ARTIFACT_ID }, additionalProperties: false },
  },
];

export function createArtifactTools(deps: Deps, options: ToolOptions): ArtifactTools {
  const base = (options.baseUrl ?? '').replace(/\/$/, '');
  const link = (path: string) => (base ? `${base}${path}` : path);

  const view = (meta: ArtifactMeta) => ({
    id: meta.id,
    title: meta.title,
    description: meta.description,
    version: meta.version,
    versions: meta.versions.map((v) => ({ version: v.version, bytes: v.bytes, createdAt: v.createdAt })),
    shareUrl: meta.shareToken ? link(`/s/${meta.shareToken}`) : null,
    url: link(`/v/${meta.id}`),
  });

  const handler = async (
    name: string,
    args: Record<string, unknown>,
    principal: Principal,
  ): Promise<unknown> => {
    switch (name) {
      case 'artifact_publish': {
        const { meta } = await publishArtifact(deps, {
          title: str(args, 'title'),
          html: str(args, 'html'),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          owner: principal.id,
        });
        return view(meta);
      }
      case 'artifact_update': {
        const meta = await updateArtifact(deps, {
          id: str(args, 'id'),
          by: principal.id,
          expectedVersion: num(args, 'expectedVersion'),
          ...(typeof args.html === 'string' ? { html: args.html } : {}),
          ...(Array.isArray(args.edits) ? { edits: args.edits as { oldStr: string; newStr: string }[] } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
        });
        return view(meta);
      }
      case 'artifact_get': {
        const read = await getArtifact(deps, str(args, 'id'), typeof args.version === 'number' ? args.version : undefined);
        if (read.meta.owner !== principal.id) throw new DomainError('forbidden', 'That artifact belongs to someone else');
        return { ...view(read.meta), html: read.html };
      }
      case 'artifact_list': {
        const limit = Math.min(Math.max(typeof args.limit === 'number' ? args.limit : 20, 1), 100);
        return { artifacts: (await listArtifacts(deps, principal.id, limit)).map(view) };
      }
      case 'artifact_share': {
        const { token } = await shareArtifact(deps, {
          id: str(args, 'id'),
          by: principal.id,
          ...(args.rotate === true ? { rotate: true } : {}),
        });
        return { id: str(args, 'id'), shareUrl: link(`/s/${token}`) };
      }
      case 'artifact_unshare': {
        const meta = await unshareArtifact(deps, { id: str(args, 'id'), by: principal.id });
        return view(meta);
      }
      case 'artifact_delete': {
        const result = await deleteArtifact(deps, { id: str(args, 'id'), by: principal.id });
        return { id: str(args, 'id'), deleted: true, ...result };
      }
      default:
        throw new DomainError('invalid', `Unknown tool: ${name}`);
    }
  };

  return {
    specs: SPECS,
    async call(name, args, context = {}) {
      try {
        if (!SPECS.some((spec) => spec.name === name)) throw new DomainError('invalid', `Unknown tool: ${name}`);
        const principal = await options.auth.authenticate(context);
        const payload = await handler(name, args, principal);
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
      } catch (error) {
        const code = toCode(error);
        const detail = error instanceof DomainError ? error.detail : {};
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: code, message: messageOf(error), ...detail }, null, 2),
            },
          ],
        };
      }
    },
  };
}

/** Mount onto an existing MCP server, whichever SDK generation it uses. */
export interface ToolHost {
  /** `server.registerTool(name, meta, handler)` (SDK ≥1.10) */
  registerTool?(name: string, meta: Record<string, unknown>, handler: (args: never, extra?: never) => Promise<ToolResult>): unknown;
  /** `server.tool(name, description, schema, handler)` (older SDK) */
  tool?(name: string, description: string, schema: Record<string, unknown>, handler: (args: never, extra?: never) => Promise<ToolResult>): unknown;
}

export function registerArtifactTools(
  host: ToolHost,
  deps: Deps,
  options: ToolOptions & { readonly principalFrom?: (extra: unknown) => AuthContext },
): ArtifactTools {
  const tools = createArtifactTools(deps, options);
  const principalFrom = options.principalFrom ?? (() => ({ principal: { id: options.auth.name === 'anonymous' ? 'local' : 'auto' } }));

  for (const spec of tools.specs) {
    const handler = async (args: Record<string, unknown>, extra?: unknown) => tools.call(spec.name, args, principalFrom(extra));
    if (host.registerTool) {
      host.registerTool(spec.name, { title: spec.title, description: spec.description, inputSchema: spec.inputSchema }, handler as never);
    } else if (host.tool) {
      host.tool(spec.name, spec.description, spec.inputSchema, handler as never);
    } else {
      throw new Error('The MCP server exposes neither registerTool() nor tool()');
    }
  }
  return tools;
}

function str(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim().length === 0) throw new DomainError('invalid', `${key} is required`);
  return value;
}

function num(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new DomainError('invalid', `${key} must be an integer`);
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { DEFAULT_LIMITS };
