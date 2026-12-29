/**
 * Supabase adapter: artifactkit on a Supabase project through the Data API (PostgREST), no direct
 * database connection and no mandatory SDK dependency.
 *
 * The client is injected as a structural type — anything with `rpc(name, args)` that resolves to
 * `{ data, error }`, which is exactly what `@supabase/supabase-js` gives you. Hand it a SERVICE-ROLE
 * client: the schema grants the RPCs to `service_role` only.
 *
 * Every call is one of the narrow `artifactkit_*` functions in `SUPABASE_SCHEMA_SQL`; the adapter can
 * reach nothing else and sends no SQL. Writes that must be atomic (`put`: metadata, version guard and
 * new bodies) are a single RPC, so they are one transaction.
 *
 * The core uses putWithBodies to attach each operation's bodies to its metadata, so concurrent
 * writes can safely share one adapter instance. The legacy low-level bodies.put + store.put
 * protocol is retained for sequential callers only; buffered bodies are never returned by reads.
 * State, access settings, leads and analytics are opt-in through the additive collaboration and analytics
 * migrations (exact operator order: docs/native-stores.md). The base migration includes the durable activity cursor.
 *
 * ADR 0007: `grants` and `docs` are the native GrantStore and DocStore over the same kind of RPC, and
 * the artifact store keeps the runtime declaration (`capabilities`, `contract`). The first write that
 * carries a declaration checks the installed schema version, because an older `artifactkit_put`
 * would accept the call and silently drop the declaration.
 */

import type { ArtifactId, ArtifactMeta } from '../../domain/artifact/artifact.ts';
import type { ThreadId, ThreadState } from '../../domain/comment/thread.ts';
import { readOrigin } from '../../domain/comment/origin.ts';
import { readSuggestion, suggestionOf } from '../../domain/comment/suggestion.ts';
import type { DeclaredCapabilities } from '../../domain/capability/registry.ts';
import { conflict, quotaExceeded, unsupported } from '../../domain/errors.ts';
import type { StateEntry } from '../../domain/state/state.ts';
import type { AccessStore, AnalyticsStore, ArtifactStore, ArtifactWriteOptions, BodyStore, CommentStore, DocStore, GrantStore, LeadStore, MutationOptions, StateStore, UploadTicketLedger, StoreMetadataOptions, SuggestionStoreOption } from '../../ports/index.ts';
import { createSupabaseEventLog, type SupabaseActivity } from './events.ts';
import { RUNTIME_SCHEMA_VERSION, SUPABASE_EVENT_SCHEMA_VERSION } from '../sql/runtime-schema.ts';
import { createRpcDocStore, createRpcGrantStore, type RpcDocStoreOptions } from '../sql/rpc-stores.ts';
import { SUPABASE_ANALYTICS_SCHEMA_SQL } from './analytics-schema.ts';
export { SUPABASE_ANALYTICS_SCHEMA_SQL } from './analytics-schema.ts';
import { SUPABASE_COLLABORATION_SCHEMA_SQL } from './collaboration-schema.ts';
export { SUPABASE_COLLABORATION_SCHEMA_SQL } from './collaboration-schema.ts';
import { SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL } from './tickets-schema.ts';
export { SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL } from './tickets-schema.ts';
/** Additive event table/RPC definitions for hosts upgrading an existing schema. */
export { SUPABASE_EVENT_SCHEMA_SQL, SUPABASE_EVENT_RPC_NAMES } from './events.ts';
import { SUPABASE_SCHEMA_SQL } from './schema.ts';

export { SUPABASE_SCHEMA_SQL, SUPABASE_RPC_NAMES, SUPABASE_CORE_RPC_NAMES } from './schema.ts';

export interface SupabaseRpcError {
  readonly message: string;
  readonly code?: string;
  readonly details?: string | null;
  readonly hint?: string | null;
}

/** The slice of a Supabase client the adapter uses. `SupabaseClient` satisfies it as is. */
export interface SupabaseLike {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: SupabaseRpcError | null }>;
}

export interface SupabaseAdapter {
  readonly store: ArtifactStore;
  readonly bodies: BodyStore;
  /** Durable activity shared by every service instance in this project. */
  readonly events: SupabaseActivity;
  readonly comments: CommentStore;
  /** Who besides the owner may use an artifact (ADR 0007). */
  readonly grants: GrantStore;
  /** The `db` capability's documents, with native queries and atomic batches (ADR 0007). */
  readonly docs: DocStore;
  readonly state: StateStore;
  readonly access: AccessStore;
  readonly leads: LeadStore;
  readonly analytics: AnalyticsStore;
  /** One-time upload tickets (ADR 0007 section 8): shared across instances, `take` is one atomic delete. */
  readonly tickets: UploadTicketLedger;
  /** The idempotent migration: paste into a migration or the SQL editor. */
  readonly schema: string;
}

// One RPC client represents one project. Reusing it across request-local adapter objects must
// preserve outbox identity when a longer-lived event service receives a committed batch.
const projectLogs = new WeakMap<SupabaseLike, SupabaseActivity>();

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();

export function createSupabaseAdapter(client: SupabaseLike, options: RpcDocStoreOptions & StoreMetadataOptions & SuggestionStoreOption = {}): SupabaseAdapter {
  const keepsOwnerOrg = options.keepsOwnerOrg === true;
  const keepsVisibility = options.keepsVisibility === true;
  const keepsSuggestions = options.keepsSuggestions === true;
  const rpc = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) {
      // PGRST202 / 42883: the function is not there, i.e. the migration has not been run.
      if (error.code === 'PGRST202' || error.code === '42883') {
        throw new Error(
          `artifactkit schema is not installed (${fn} not found). Run SUPABASE_SCHEMA_SQL once with a privileged connection.`,
        );
      }
      throw new Error(`artifactkit ${fn} failed: ${error.message}${error.code ? ` (${error.code})` : ''}`);
    }
    return data as T;
  };

  /** Bodies written by this request, not yet flushed with their metadata. */
  const pending = new Map<string, string>();

  let versionCheck: Promise<number> | undefined;
  function installedVersion(): Promise<number> {
    versionCheck ??= (async () => {
      const { data, error } = await client.rpc('artifactkit_schema_version');
      if (error?.code === '42883' || error?.code === 'PGRST202') {
        versionCheck = undefined;
        return 0;
      }
      if (error) throw new Error(`Cannot check the artifactkit schema version: ${error.message}`);
      const version = Number(data) || 0;
      // Existing warm instances must discover a migration applied while they are serving.
      if (version < SUPABASE_EVENT_SCHEMA_VERSION) versionCheck = undefined;
      return version;
    })().catch((error) => { versionCheck = undefined; throw error; });
    return versionCheck;
  }

  async function requireDeclarationSchema() {
    const version = await installedVersion();
    if (version < RUNTIME_SCHEMA_VERSION) throw unsupported(
      "This project's artifactkit schema would drop the page's runtime capabilities. Run SUPABASE_SCHEMA_SQL, then retry.",
      { installed: version, required: RUNTIME_SCHEMA_VERSION },
    );
  }

  /**
   * An older schema's write function has no `share_password_hash` column to fill, and would store the
   * share without the passphrase — a link that looks protected and is not. Refuse instead.
   */
  async function requireSharePasswordSchema() {
    const version = await installedVersion();
    if (version < RUNTIME_SCHEMA_VERSION) throw unsupported(
      "This project's artifactkit schema would drop the share passphrase and leave the link open. Run SUPABASE_SCHEMA_SQL, then retry.",
      { installed: version, required: RUNTIME_SCHEMA_VERSION },
    );
  }
  /**
   * An older schema's write function has no `visibility` column to fill: it would accept a `team` write and store
   * the artifact as private while the caller is told it is shared with the team. The listing function ships in the
   * same migration, so its presence says the column and the write function are current. Checked once it succeeds.
   */
  let visibilitySchema: Promise<void> | undefined;
  function requireVisibilitySchema(): Promise<void> {
    visibilitySchema ??= (async () => {
      const { error } = await client.rpc('artifactkit_list_visible', { p_owner: '', p_org: null, p_limit: 0, p_use_org: false });
      if (error) {
        visibilitySchema = undefined;
        if (error.code === '42883' || error.code === 'PGRST202') {
          throw unsupported("This project's artifactkit schema has no artifact visibility yet and would store a team artifact as private. Run SUPABASE_SCHEMA_SQL, then retry.");
        }
        throw new Error(`Cannot check the artifactkit visibility schema: ${error.message}`);
      }
    })();
    return visibilitySchema;
  }
  /**
   * An older schema's write function ignores the key it does not know and keeps the comment without its patch. The
   * marker function ships in the same migration as the column, so its presence says both are current.
   */
  let suggestionSchema: Promise<void> | undefined;
  function requireSuggestionSchema(): Promise<void> {
    suggestionSchema ??= (async () => {
      const { error } = await client.rpc('artifactkit_keeps_suggestions');
      if (error) {
        suggestionSchema = undefined;
        if (error.code === '42883' || error.code === 'PGRST202') {
          throw unsupported("This project's artifactkit schema has no suggestions yet and would drop the proposed edit. Run SUPABASE_SCHEMA_SQL, then retry.");
        }
        throw new Error(`Cannot check the artifactkit suggestion schema: ${error.message}`);
      }
    })();
    return suggestionSchema;
  }
  const available = async () => (await installedVersion()) >= SUPABASE_EVENT_SCHEMA_VERSION;
  const events = projectLogs.get(client) ?? createSupabaseEventLog(rpc, available);
  projectLogs.set(client, events);
  const mutationLog = async () => await available() ? events : undefined;
  const mutate = <T>(fn: string, args: Record<string, unknown>, options?: MutationOptions): Promise<T> =>
    options?.events?.length
      ? rpc<T>('artifactkit_write_events', { p_write: fn, p_args: args, p_events: options.events })
      : rpc<T>(fn, args);

  async function commit(
    meta: ArtifactMeta,
    options: ArtifactWriteOptions | undefined,
    staged: ReadonlyMap<string, string>,
  ): Promise<void> {
    const expect = options?.expectVersion;
    if (meta.capabilities !== undefined) await requireDeclarationSchema();
    if (meta.sharePasswordHash !== undefined) await requireSharePasswordSchema();
    if (keepsVisibility && meta.visibility !== undefined) await requireVisibilitySchema();
    const mode = expect === null ? 'create' : typeof expect === 'number' ? 'cas' : 'replace';

    // Only versions that came with a buffered body are written; older versions are already stored.
    const flushed: string[] = [];
    const versions: Record<string, unknown>[] = [];
    if (mode !== 'replace' || staged !== pending) {
      for (const entry of meta.versions) {
        const key = `${meta.id}/${entry.version}`;
        const body = staged.get(key);
        if (body === undefined) continue;
        flushed.push(key);
        versions.push({
          version: entry.version,
          body,
          bytes: entry.bytes,
          created_by: entry.createdBy,
          created_at: entry.createdAt,
        });
      }
    }

    let result: { ok: boolean; code?: string; currentVersion?: number };
    try {
      result = await mutate<{ ok: boolean; code?: string; currentVersion?: number }>('artifactkit_put', {
        p_meta: {
          id: meta.id,
          title: meta.title,
          description: meta.description,
          owner: meta.owner,
          version: meta.version,
          share_token: meta.shareToken,
          share_password_hash: meta.sharePasswordHash ?? null,
          created_at: meta.createdAt,
          updated_at: meta.updatedAt,
          // Always sent, null when nothing is declared, so a write clears what the aggregate cleared.
          capabilities: meta.capabilities ?? null,
          contract: meta.contract ?? null,
          // Only sent by a host that opted in, so the default payload is exactly what it always was.
          ...(keepsOwnerOrg ? { owner_org: meta.ownerOrg ?? null } : {}),
          // Sent on every write by a host that opted in, null for private, so a change back to private is stored.
          ...(keepsVisibility ? { visibility: meta.visibility ?? null } : {}),
        },
        p_mode: mode,
        p_expect_version: typeof expect === 'number' ? expect : null,
        p_versions: versions,
        ...(options?.events?.length && options.expectShareToken !== undefined ? { p_expected_share_token: options.expectShareToken } : {}),
      }, options);
    } finally {
      // Win or lose, these bodies are spent: a loser's buffered body must never be served or
      // flushed for the same id/version later.
      if (staged === pending) for (const key of flushed) pending.delete(key);
    }

    if (!result.ok) {
      if (result.code === 'exists') throw conflict('An artifact with this id already exists', { id: meta.id });
      if (result.code === 'not_found') throw conflict('No such artifact', { id: meta.id });
      throw conflict('The artifact changed since it was read', {
        id: meta.id,
        expectedVersion: expect,
        currentVersion: result.currentVersion,
      });
    }
  }

  const store: ArtifactStore = {
    mutationLog,
    managesShareIndex: available,
    capabilities: { atomicConditionalWrite: true, consistentListings: true, transactionalBodies: true, keepsRuntimeDeclaration: true, ...(keepsOwnerOrg ? { keepsOwnerOrg: true } : {}), ...(keepsVisibility ? { keepsVisibility: true } : {}) },

    async get(id) {
      const row = await rpc<Row | null>('artifactkit_get', { p_id: id });
      return row ? toMeta(row, keepsOwnerOrg, keepsVisibility) : null;
    },

    async put(meta, options) {
      await commit(meta, options, pending);
    },

    async putWithBodies(meta, bodies, options) {
      await commit(meta, options, new Map(bodies.map((body) => [body.key, body.html])));
    },

    async remove(id) {
      await rpc('artifactkit_remove', { p_id: id });
    },

    async list(owner, options) {
      const rows = await rpc<Row[] | null>('artifactkit_list', { p_owner: owner, p_limit: options?.limit ?? 50 });
      return (rows ?? []).map((row) => toMeta(row, keepsOwnerOrg, keepsVisibility));
    },

    ...(keepsVisibility
      ? {
          async listVisible(query: { owner: string; org?: string; limit: number }) {
            const result = await rpc<{ items: Row[] | null; total: number | string } | null>('artifactkit_list_visible', {
              p_owner: query.owner,
              p_org: query.org ?? null,
              p_limit: query.limit,
              p_use_org: keepsOwnerOrg,
            });
            return {
              items: (result?.items ?? []).map((row) => toMeta(row, keepsOwnerOrg, keepsVisibility)),
              total: Number(result?.total ?? 0),
            };
          },
        }
      : {}),

    async putShare(token, id) {
      await rpc('artifactkit_put_share', { p_token: token, p_id: id });
    },
    async resolveShare(token) {
      return (await rpc<string | null>('artifactkit_resolve_share', { p_token: token })) as ArtifactId | null;
    },
    async removeShare(token) {
      await rpc('artifactkit_remove_share', { p_token: token });
    },
  };

  /**
   * This adapter stores version bodies only (`<artifactId>/<version>`). A key of any other shape would
   * be buffered per instance, never flushed with a metadata write, and read back as null: silently
   * lost data. Refuse it so a host finds out at the first write. Hosts that keep other bodies use a
   * `ArtifactRemovalHook` over their own storage, or the Postgres adapter's `artifact_blob` table.
   */
  const versionKey = (key: string): { id: string; version: number } => {
    const match = /^([^/]+)\/([1-9]\d*)$/.exec(key);
    if (!match) throw unsupported('The Supabase adapter stores only "<artifactId>/<version>" bodies', { key });
    return { id: match[1]!, version: Number(match[2]) };
  };

  const bodies: BodyStore = {
    async put(key, html) {
      versionKey(key);
      pending.set(key, html);
    },
    async get(key) {
      const { id, version } = versionKey(key);
      return rpc<string | null>('artifactkit_get_body', { p_id: id, p_version: version });
    },
    async removeArtifact(id) {
      for (const key of [...pending.keys()]) if (key.startsWith(`${id}/`)) pending.delete(key);
      return Number(await rpc<number | null>('artifactkit_remove_bodies', { p_id: id })) || 0;
    },
  };

  const comments: CommentStore = {
    ...(keepsSuggestions ? { keepsSuggestions: true } : {}),
    mutationLog,
    async listThreads(artifactId) {
      const rows = await rpc<ThreadRow[] | null>('artifactkit_list_threads', { p_artifact_id: artifactId });
      return (rows ?? []).map((row) => toThread(row, keepsSuggestions));
    },
    async getThread(id: ThreadId) {
      const row = await rpc<ThreadRow | null>('artifactkit_get_thread', { p_id: id });
      return row ? toThread(row, keepsSuggestions) : null;
    },
    async putThread(state, options) {
      if (state.comments.some((c) => suggestionOf(c) !== null)) {
        if (!keepsSuggestions) throw unsupported('This store does not keep suggestions: create it with keepsSuggestions and run its schema');
        await requireSuggestionSchema();
      }
      await mutate('artifactkit_put_thread', {
        p_thread: {
          id: state.id,
          artifact_id: state.artifactId,
          version: state.anchor.version,
          anchor_id: state.anchor.anchorId,
          anchor_text: state.anchor.anchorText,
          status: state.status,
          created_at: state.createdAt,
          resolved_at: state.resolvedAt,
          comments: state.comments.map((c) => ({
            id: c.id,
            author_id: c.authorId,
            author_name: c.authorName,
            body: c.body,
            origin: c.origin,
            ...(c.suggestion ? { suggestion: c.suggestion } : {}),
            created_at: c.createdAt,
          })),
        },
      }, options);
    },
  };

  const stateCall = <T>(op: string, id: string, scope = '', key = '', extra: Record<string, unknown> = {}, options?: MutationOptions) => mutate<T>('artifactkit_state', { p_op: op, p_id: id, p_scope: scope, p_key: key, ...extra }, options);
  const state: StateStore = {
    mutationLog,
    get: (id, scope, key) => stateCall('get', id, scope, key),
    list: (id, scope, prefix) => stateCall('list', id, scope, prefix),
    usage: (id) => stateCall('usage', id),
    remove: (id, scope, key, opts) => stateCall('remove', id, scope, key, {}, opts),
    removeArtifact: (id) => stateCall('removeArtifact', id),
    put: (entry, opts) => stateCall<StateEntry>('put', entry.artifactId, entry.scope, entry.key, { p_entry: entry }, opts),
    async putIfRev(entry, rev, opts) {
      return (await stateCall<StateEntry | false>('put', entry.artifactId, entry.scope, entry.key, { p_entry: entry, p_expect_rev: rev, p_conditional: true }, opts)) !== false;
    },
  };
  const access: AccessStore = {
    get: (id) => rpc('artifactkit_access', { p_id: id }),
    put: (id, settings, rev) => rpc('artifactkit_access', { p_id: id, p_settings: settings, p_expect_rev: rev }),
    removePerson: async (email) => Number(await rpc('artifactkit_access_remove_person', { p_email: email })) || 0,
  };
  const leads: LeadStore = {
    capabilities: { dedupesEmail: true, consistentListings: true },
    record: (lead) => rpc('artifactkit_leads', { p_op: 'record', p_id: lead.artifactId, p_lead: lead }),
    list: (id) => rpc('artifactkit_leads', { p_op: 'list', p_id: id }),
    count: (id) => rpc('artifactkit_leads', { p_op: 'count', p_id: id }),
    prune: (before) => rpc('artifactkit_leads', { p_op: 'prune', p_before: before }),
    removePerson: async (email) => Number(await rpc('artifactkit_leads', { p_op: 'removePerson', p_lead: { email } })) || 0,
  };
  const analytics: AnalyticsStore = {
    async recordView(input) { await rpc('artifactkit_record_view', { p_view: input }); },
    summaries: (ids) => rpc('artifactkit_analytics', { p_ids: ids }),
  };
  const ticketCall = async <T>(args: Record<string, unknown>): Promise<T> => {
    try {
      return await rpc<T>('artifactkit_upload_ticket', args);
    } catch (error) {
      if (error instanceof Error && error.message.includes('schema is not installed')) {
        throw new Error('artifactkit upload tickets are not installed (artifactkit_upload_ticket not found). Run SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL once with a privileged connection.');
      }
      throw error;
    }
  };
  const tickets: UploadTicketLedger = {
    capabilities: { atomicTake: true },
    async put(record) {
      const result = await ticketCall<{ quota?: boolean } | null>({ p_op: 'put', p_record: record, p_now: Math.floor(Date.now() / 1000) });
      if (result?.quota) throw quotaExceeded('Too many outstanding upload tickets; use or wait out some');
    },
    take: (id, nowSeconds) => ticketCall({ p_op: 'take', p_id: id, p_now: nowSeconds }),
  };
  return {
    store,
    bodies,
    events,
    comments,
    grants: createRpcGrantStore(rpc),
    docs: { ...createRpcDocStore(rpc, options, mutate), mutationLog },
    state,
    access,
    leads,
    analytics,
    tickets,
    // Base + native stores first, then collaboration, analytics, then upload tickets (docs/native-stores.md).
    schema: SUPABASE_SCHEMA_SQL + SUPABASE_COLLABORATION_SCHEMA_SQL + SUPABASE_ANALYTICS_SCHEMA_SQL + SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL,
  };
}

type Row = {
  id: string;
  title: string;
  description?: string | null;
  owner: string;
  version: number | string;
  share_token?: string | null;
  share_password_hash?: string | null;
  owner_org?: string | null;
  visibility?: string | null;
  created_at: string;
  updated_at: string;
  capabilities?: DeclaredCapabilities | null;
  contract?: string | null;
  versions: { version: number | string; bytes: number | string; created_by: string; created_at: string }[];
};

type ThreadRow = {
  id: string;
  artifact_id: string;
  version: number | string;
  anchor_id: string | null;
  anchor_text: string | null;
  status: string;
  created_at: string;
  resolved_at: string | null;
  comments: { id: string; author_id: string | null; author_name: string; body: string; origin?: unknown; suggestion?: unknown; created_at: string }[];
};

function toMeta(row: Row, keepsOwnerOrg = false, keepsVisibility = false): ArtifactMeta {
  return {
    id: row.id as ArtifactId,
    title: row.title,
    description: row.description ?? '',
    owner: row.owner,
    version: Number(row.version),
    versions: row.versions.map((v) => ({
      version: Number(v.version),
      bytes: Number(v.bytes),
      createdAt: iso(v.created_at),
      createdBy: v.created_by,
    })),
    shareToken: row.share_token ?? null,
    ...(row.share_password_hash ? { sharePasswordHash: row.share_password_hash } : {}),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(keepsOwnerOrg && row.owner_org ? { ownerOrg: row.owner_org } : {}),
    ...(keepsVisibility && row.visibility === 'team' ? { visibility: 'team' as const } : {}),
    // No declaration stays as it was before ADR 0007 (no keys), matching what memory returns.
    ...(row.capabilities == null ? {} : { capabilities: row.capabilities, contract: row.contract ?? null }),
  };
}

function toThread(row: ThreadRow, keepsSuggestions: boolean): ThreadState {
  return {
    id: row.id as ThreadId,
    artifactId: row.artifact_id,
    anchor: { anchorId: row.anchor_id ?? null, anchorText: row.anchor_text ?? null, version: Number(row.version) },
    status: row.status === 'resolved' ? 'resolved' : 'open',
    comments: row.comments.map((c) => ({
      id: c.id,
      authorId: c.author_id ?? null,
      authorName: c.author_name,
      body: c.body,
      origin: readOrigin(c.origin),
      ...(keepsSuggestions && c.suggestion != null ? { suggestion: readSuggestion(c.suggestion) } : {}),
      createdAt: iso(c.created_at),
    })),
    createdAt: iso(row.created_at),
    resolvedAt: row.resolved_at ? iso(row.resolved_at) : null,
  };
}
