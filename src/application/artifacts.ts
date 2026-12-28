/**
 * The application layer: use cases. Orchestration only — read a port, call a domain method, write a
 * port, publish events. No storage technology, no HTTP, no framework is knowable from here.
 */

import { Artifact, asArtifactId, bodyKey, isVisibility, notFoundVersion, type AcceptedSuggestion, type ArtifactEvent, type ArtifactId, type ArtifactMeta, type Visibility } from '../domain/artifact/artifact.ts';
import { decodeBase64Url, encodeBase64Url } from '../domain/base64url.ts';
import { DomainError, conflict, forbidden, notFound, invalid, type DomainErrorCode } from '../domain/errors.ts';
import { DEFAULT_LIMITS, type Limits } from '../domain/policy/contract.ts';
import { accessFor, DEFAULT_ACCESS } from '../domain/access.ts';
import { normalizeEmail } from '../domain/invite.ts';
import { artifactCsp } from '../domain/policy/csp.ts';
import { normalizePage, pageValidator, type PageNote, type PagePolicy } from './page-policy.ts';
import { unsupported } from '../domain/errors.ts';
import type { AccessRequestStore, AccessStore, AnalyticsStore, ArtifactRemovalHook, ArtifactStore, AssetStore, BodyStore, CommentStore, DocStore, EmbedGrantStore, FileSourceRegistry, GrantStore, InviteStore, LeadStore, MessageSender, PersonRemovalHook, PrincipalDirectory, RoomHub, Runtime, Sampler, SearchIndex, StateStore, ToolGateway, UploadTicketLedger, VerificationCodeStore } from '../ports/index.ts';
import { commitMutation, type ActivityReader } from './events.ts';
import { assertDeclarationServable } from './capabilities/declaration.ts';
import { checkSharePassword, hashSharePassword, type SharePasswordHasher, type SharePasswordStale } from './share-password.ts';
import type { WriteGate } from './write-gate.ts';
import type { ArtifactPolicy } from './policy.ts';
import type { SuggestionOptions } from './suggestions.ts';

export interface Deps {
  readonly store: ArtifactStore;
  readonly bodies: BodyStore;
  readonly comments: CommentStore;
  /** Optional: a deployment without a state store simply has no artifact state routes. */
  readonly state?: StateStore;
  /** Optional: single-use access codes for verified email. Absent means no code can be issued. */
  readonly codes?: VerificationCodeStore;
  /** Optional: how an invite or a code leaves the building. Absent means a code is minted but unsent. */
  readonly sender?: MessageSender;
  /**
   * Optional: who was invited, and what happened to it (ADR 0009). Absent means invites are sent but
   * nothing is recorded — the mail still works, the attribution does not.
   */
  readonly invites?: InviteStore;
  /** Optional: pending access requests. Absent means the deployment does not take them. */
  readonly requests?: AccessRequestStore;
  readonly access?: AccessStore;
  readonly leads?: LeadStore;
  /** A deployment opts in to embeds by installing its own grant store. */
  readonly embedGrants?: EmbedGrantStore;
  readonly analytics?: AnalyticsStore;
  /**
   * Optional: the host's own search index. Absent means search walks the store's bodies, which is the
   * default and needs no index at all. Present and answering `null` also walks, so a cold index is a
   * slower answer rather than an empty one. It returns CANDIDATES only — the use case still reads the
   * bodies, matches the text and bounds the answer.
   */
  readonly search?: SearchIndex;
  /** Optional: webhook subscriptions. Absent means the deployment has no webhook routes. */
  readonly webhooks?: {
    create(input: { ownerId: string; url: string; kinds?: unknown; artifactIds?: unknown }): Promise<unknown>;
    list(ownerId: string): Promise<unknown[]>;
    remove(id: string, ownerId: string): Promise<boolean>;
    rotate(id: string, ownerId: string): Promise<unknown>;
    deadLetters(id: string, ownerId: string): Promise<unknown[]>;
    drain(options?: { subscriptionId?: string; ownerId?: string; limit?: number }): Promise<unknown>;
  };
  /** Optional: reading the event cursor. Publishing goes through `runtime.events`. */
  readonly events?: ActivityReader;
  readonly runtime: Runtime;
  readonly limits?: Limits;
  /** Optional page policy (ADR 0011): default normalization, a host validator, notes for the agent. Absent means today's behaviour. */
  readonly pages?: PagePolicy;
  /**
   * Optional authorization policy for reads and comments beyond the owner (ADR 0011 section 2): who else may see
   * and comment on an artifact through the MCP tools, and what `artifact_list` enumerates. Absent means the owner
   * and nobody else, byte for byte today's behaviour. See `application/policy.ts`.
   */
  readonly policy?: ArtifactPolicy;
  /**
   * Turns suggestions on (ADR 0016 section 4): people who may not publish can propose a small edit, and somebody with
   * edit rights accepts or rejects it. Absent means there are none, and nothing about this deployment changes. See
   * `application/suggestions.ts` for what turning it on changes, `editMode` above all.
   */
  readonly suggestions?: SuggestionOptions;
  /**
   * The capability runtime's ports (ADR 0007). All optional: a deployment that wires none of them is
   * the single-owner deployment it always was. `docs` defaults to a state-backed store when `state`
   * is present; `grants` and `directory` default to "owner only".
   */
  readonly caps?: RuntimePorts;
  /**
   * The host verifies visitors' email by its own means (and passes `AccessIdentity` to the use cases), so
   * link roles above `viewer` are meaningful even with no `PrincipalDirectory` (ADR 0006 section 3).
   */
  readonly verifiesVisitors?: boolean;
  /**
   * Optional: removal sweeps for data the kit cannot see (a host's own tables, a search index, a CDN).
   * `deleteArtifact` runs each one after the metadata is gone, best-effort, in registration order.
   * See `ArtifactRemovalHook`.
   */
  readonly removalHooks?: readonly ArtifactRemovalHook[];
  /** Host sweeps for one person's data the kit cannot see, run by `erasePerson`. */
  readonly personRemovalHooks?: readonly PersonRemovalHook[];
  /**
   * Optional: a switch that pauses every mutation while reads keep working (ADR 0011 section 6). Consulted by
   * each mutating MCP tool, the stock REST handler's mutating routes and upload redemption, after the caller is
   * authenticated. Absent means no check at all.
   */
  readonly writeGate?: WriteGate;
  /**
   * Also gate comment writes (comment, reply, resolve) through `writeGate`. Default false: comments usually stay
   * open while artifact writes are paused, because they never touch the artifact's bytes.
   */
  readonly gateComments?: boolean;
  /**
   * Optional: the domain segment that leads a one-time upload ticket's signed payload (default `ut1`). A host with
   * its own ticket format names its own, so a ticket this kit mints is redeemable by the host's route, and the
   * reverse. 1 to 32 letters, digits, `_` or `-`. Changing it invalidates tickets minted under the old value, which
   * live at most 15 minutes. Pair it with `runtime.ids.ticketId` for the id.
   */
  readonly ticketDomain?: string;
  /**
   * Optional: the format new share passphrases are hashed with. Default: the built-in PBKDF2. Hashes
   * already stored keep verifying through whichever accepted hasher their prefix names.
   */
  readonly passwordHasher?: SharePasswordHasher;
  /**
   * Optional: further formats that may verify, matched by prefix. The built-in PBKDF2 and
   * `passwordHasher` always can. A stored value with a prefix none of them claims fails closed.
   */
  readonly passwordHashers?: readonly SharePasswordHasher[];
  /**
   * Optional, and the only way a rehash is ever written: called after a visitor's passphrase verified
   * against a stale format (see `SharePasswordHasher.needsRehash`). The kit itself never writes during
   * verification. Errors are swallowed.
   */
  readonly onSharePasswordStale?: (event: SharePasswordStale) => void | Promise<void>;
}

export interface RuntimePorts {
  readonly grants?: GrantStore;
  readonly directory?: PrincipalDirectory;
  readonly docs?: DocStore;
  /** One-time upload tickets; absent means `artifact_upload_url` and the upload route are `unsupported`. */
  readonly tickets?: UploadTicketLedger;
  /** Where `assets` keeps bytes. Absent means a page cannot declare `assets` here. */
  readonly assets?: AssetStore;
  /** The file sources this host registered, by name. Absent means a page cannot declare `files` here. */
  readonly files?: FileSourceRegistry;
  /** `room`: absent means the capability is not served. */
  readonly rooms?: RoomHub;
  /** `sample`: absent means the capability is not served (it cannot work without a model). */
  readonly sampler?: Sampler;
  /** `mcp`: the servers the host registered. Absent means the capability is not served. */
  readonly tools?: ToolGateway;
}

const limitsOf = (deps: Deps): Limits => deps.limits ?? DEFAULT_LIMITS;

export interface PublishResult {
  readonly meta: ArtifactMeta;
  /** What the kit or the host's page policy did to the page; absent when nothing was said. */
  readonly notes?: readonly PageNote[];
}

export async function publishArtifact(
  deps: Deps,
  input: {
    title: string;
    html: string;
    description?: string;
    owner: string;
    /** The runtime capabilities the page declares (ADR 0007); validated against the registry. */
    capabilities?: unknown;
    contract?: unknown;
    /** Opt in to wrapping an HTML fragment into the complete document the contract requires. */
    normalize?: boolean;
    /** The owner's organisation (ADR 0011). Dropped, not refused, when the store does not keep it. */
    ownerOrg?: string;
    /**
     * Who may see it beyond the owner (ADR 0011). `team` is refused as `unsupported` by a store that does not keep
     * it, instead of quietly publishing a private artifact; `private` (and absent) store nothing.
     */
    visibility?: Visibility;
  },
): Promise<PublishResult> {
  if (input.visibility !== undefined && !isVisibility(input.visibility)) throw invalid('visibility is "private" or "team"');
  if (input.visibility === 'team') assertStoreKeepsVisibility(deps);
  const page = normalizePage(deps.pages, { html: input.html, title: input.title, requested: input.normalize === true });
  const validate = pageValidator(deps.pages);
  const artifact = Artifact.create({
    id: deps.runtime.ids.artifactId(),
    title: input.title,
    ...(input.description === undefined ? {} : { description: input.description }),
    html: page.html,
    owner: input.owner,
    now: deps.runtime.now(),
    limits: limitsOf(deps),
    ...(validate ? { validate } : {}),
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
    ...(input.contract === undefined ? {} : { contract: input.contract }),
    ...(input.ownerOrg !== undefined && input.ownerOrg !== '' && deps.store.capabilities.keepsOwnerOrg === true ? { ownerOrg: input.ownerOrg } : {}),
    ...(input.visibility === 'team' ? { visibility: 'team' as const } : {}),
  });
  assertStoreKeepsDeclaration(deps, artifact.snapshot());
  await assertDeclarationServable(deps, artifact.snapshot().capabilities, input.owner);

  await persistWithBodies(deps, artifact.snapshot(), artifact.bodies(), { expectVersion: null }, artifact.pullEvents());
  return { meta: artifact.snapshot(), ...(page.notes.length ? { notes: page.notes } : {}) };
}

export interface UpdateArtifactInput {
  readonly id: string;
  readonly by: string;
  readonly expectedVersion: number;
  /** Verified by the embedding application; token is rechecked here on every edit. */
  readonly editor?: { identity: import('../domain/access.ts').AccessIdentity; token: string };
  readonly html?: string;
  readonly edits?: readonly { readonly oldStr: string; readonly newStr: string }[];
  readonly title?: string;
  readonly description?: string;
  /** Omit to carry the stored set forward, `{}` to clear, non-empty for the full new set. */
  readonly capabilities?: unknown;
  readonly contract?: unknown;
  /** Opt in to wrapping a replacement `html` fragment into a complete document (edits are never normalized). */
  readonly normalize?: boolean;
  /** The caller's level already authorises writing (an `admin` grant); see `Artifact.update`. */
  readonly authorised?: boolean;
  /**
   * Set only by `acceptSuggestion`. `assertPending` runs again inside the write, next to the version guard, so a
   * suggestion withdrawn while a reviewer was reading does not become a version.
   */
  readonly suggestion?: AcceptedSuggestion & { readonly assertPending: () => Promise<void> };
}

/** `updateArtifact`, plus what the page policy said about the page. */
export interface UpdateResult {
  readonly meta: ArtifactMeta;
  readonly notes?: readonly PageNote[];
}

export async function updateArtifact(deps: Deps, input: UpdateArtifactInput): Promise<ArtifactMeta> {
  return (await updateArtifactDetailed(deps, input)).meta;
}

export async function updateArtifactDetailed(deps: Deps, input: UpdateArtifactInput): Promise<UpdateResult> {
  if (input.edits && input.edits.length > limitsOf(deps).maxEdits) {
    throw invalid(`At most ${limitsOf(deps).maxEdits} edits per update`);
  }
  const outcome: { notes: readonly PageNote[] } = { notes: [] };
  const validate = pageValidator(deps.pages);
  const { meta } = await mutate(deps, input.id, async (artifact) => {
    let editorAuthorized = false;
    if (input.editor && deps.access) {
      const { identity, token } = input.editor;
      if (identity.id !== input.by) throw forbidden('Editor identity does not match the caller');
      const settings = (await deps.access.get(artifact.id))?.settings ?? DEFAULT_ACCESS;
      editorAuthorized = accessFor({ owner: artifact.owner, validLink: artifact.meta.shareToken === token && await deps.store.resolveShare(token) === artifact.id, identity, settings, now: deps.runtime.now(), ...(deps.suggestions ? { defaultEditMode: 'suggest' as const } : {}) }).edit;
    }
    const authorised = input.authorised === true || editorAuthorized;
    if (!authorised) artifact.assertOwner(input.by);
    if (input.suggestion) await input.suggestion.assertPending();
    // After the owner check, so a caller who may not write never learns what the host's policy thinks of a page.
    const prepared = input.html === undefined ? null : normalizePage(deps.pages, { html: input.html, ...(input.title === undefined ? {} : { title: input.title }), requested: input.normalize === true });
    outcome.notes = prepared?.notes ?? [];
    // `change`, not `update`: only a changed page or declaration mints a version. A title or description alone is a
    // metadata-only commit (the version does not move), and an update that changes nothing writes nothing.
    artifact.change({
      editorAuthorized,
      ...(input.authorised === true ? { authorised: true } : {}),
      ...(input.suggestion ? { suggestion: { id: input.suggestion.id, acceptedBy: input.suggestion.acceptedBy, autoAccepted: input.suggestion.autoAccepted } } : {}),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.contract === undefined ? {} : { contract: input.contract }),
      expectedVersion: input.expectedVersion,
      by: input.by,
      now: deps.runtime.now(),
      limits: limitsOf(deps),
      ...(validate ? { validate } : {}),
      ...(prepared ? { html: prepared.html } : {}),
      ...(input.edits === undefined ? {} : { edits: input.edits }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.description === undefined ? {} : { description: input.description }),
    });
    assertStoreKeepsDeclaration(deps, artifact.snapshot());
    // Only when the declaration was part of this update: `artifact.publish` from a page carries the stored set forward.
    if (input.capabilities !== undefined) await assertDeclarationServable(deps, artifact.snapshot().capabilities, input.by, authorised ? 'admin' : 'owner');
    // `meta` in the result is what tells mutate to commit a metadata-only change.
    return { meta: artifact.snapshot() };
  }, { bodies: 'latest' });
  return { meta, ...(outcome.notes.length ? { notes: outcome.notes } : {}) };
}

/**
 * A store that cannot keep the declaration would drop it and the page would silently lose its
 * capabilities on the next read. Refuse at the door, in words that name the way out.
 */
function assertStoreKeepsDeclaration(deps: Deps, meta: ArtifactMeta): void {
  const declares = Object.keys(meta.capabilities ?? {}).length > 0;
  if (declares && deps.store.capabilities.keepsRuntimeDeclaration !== true) {
    throw unsupported(
      'This deployment\'s artifact store does not keep runtime capabilities (memory, filesystem, Cloudflare KV, Postgres and Supabase do; ' +
        'see ADR 0007). Publish without `capabilities`, or use a store that does.',
      { capabilities: Object.keys(meta.capabilities ?? {}) },
    );
  }
}

/** Read identity, access and version metadata without fetching any HTML bodies. */
export async function getArtifactMeta(deps: Pick<Deps, 'store'>, id: string): Promise<ArtifactMeta> {
  const meta = await deps.store.get(asArtifactId(id));
  if (!meta) throw notFound('No such artifact', { id });
  return meta;
}

/**
 * One version of an artifact (the latest by default). Reads the metadata and exactly that version's body, never the
 * others. An unknown version is a `not_found` domain error carrying the id and the version asked for.
 */
export async function getArtifact(deps: Deps, id: string, version?: number): Promise<{ meta: ArtifactMeta; html: string }> {
  const meta = await getArtifactMeta(deps, id);
  const wanted = version ?? meta.version;
  if (!meta.versions.some((entry) => entry.version === wanted)) throw notFoundVersion(meta.id, wanted);
  const html = await deps.bodies.get(bodyKey(meta.id, wanted));
  if (html === null) throw notFound('Artifact body is missing', { id, version: wanted });
  return { meta, html };
}

export async function listArtifacts(deps: Deps, owner: string, limit = 50): Promise<ArtifactMeta[]> {
  return deps.store.list(owner, { limit });
}

/**
 * Read the `password` argument of a share request: `undefined` leaves the link as it is, `null` or `""`
 * removes the passphrase, a string sets it — after the length check, so a refused passphrase never
 * mints a token (a half-configured share must not exist even briefly).
 */
async function readSharePassword(deps: Deps, input: unknown): Promise<{ changed: boolean; hash: string | null }> {
  if (input === undefined) return { changed: false, hash: null };
  if (input === null || input === '') return { changed: true, hash: null };
  const verdict = checkSharePassword(input);
  if (verdict.ok === false) throw invalid(`Cannot set that password: ${verdict.message}.`);
  return { changed: true, hash: await hashSharePassword(verdict.value, deps) };
}

/**
 * Share, rotate, and (with `password`) put a passphrase on the link or take it off.
 *
 * One use case for all four acts on purpose: they all change the same metadata row, and splitting
 * them into four would let a caller hold a token without knowing whether it is protected. A rotation
 * carries the passphrase it already had — rotating is how you kill a leaked link, not how you
 * unlock one; only an explicit `password` (or `""`) moves the passphrase.
 */
export async function shareArtifact(
  deps: Deps,
  input: { id: string; by: string; rotate?: boolean; password?: string | null },
): Promise<{ token: string; passwordProtected: boolean; /** A token was minted by this call (first share or a rotation), not found already live. */ created: boolean; meta: ArtifactMeta }> {
  const asked = await readSharePassword(deps, input.password);
  return mutate(deps, input.id, async (artifact) => {
    artifact.assertOwner(input.by);
    let token: string;
    let created = false;
    if (artifact.meta.shareToken && !input.rotate) {
      token = artifact.meta.shareToken;
    } else {
      created = true;
      const atomicShare = await deps.store.managesShareIndex?.();
      if (!atomicShare && artifact.meta.shareToken && input.rotate) await deps.store.removeShare(artifact.meta.shareToken);
      token = deps.runtime.ids.shareToken();
      artifact.share({ token, by: input.by });
      if (!atomicShare) await deps.store.putShare(token, artifact.id);
    }
    if (asked.changed) artifact.protectShare({ hash: asked.hash, by: input.by });
    return { token, passwordProtected: Boolean(artifact.meta.sharePasswordHash), created, meta: artifact.snapshot() };
  }, { bodies: 'none' });
}

export async function unshareArtifact(deps: Deps, input: { id: string; by: string }): Promise<ArtifactMeta> {
  return (await unshareArtifactResult(deps, input)).meta;
}

/** `unshareArtifact`, plus whether there was a live link to revoke (`revoked`). Same write, same events. */
export async function unshareArtifactResult(
  deps: Deps,
  input: { id: string; by: string },
): Promise<{ meta: ArtifactMeta; revoked: boolean }> {
  const result = await mutate(deps, input.id, async (artifact) => {
    artifact.assertOwner(input.by);
    const previous = artifact.meta.shareToken;
    artifact.unshare({ by: input.by });
    if (previous && !(await deps.store.managesShareIndex?.())) await deps.store.removeShare(previous);
    // Signal a metadata-only commit to mutate, while keeping this use case's public return shape.
    return { meta: artifact.snapshot(), revoked: Boolean(previous) };
  }, { bodies: 'none' });
  return result;
}

/** `team` needs a store that keeps it: refuse loudly rather than leave the artifact private by accident. */
export function assertStoreKeepsVisibility(deps: Pick<Deps, 'store'>): void {
  if (deps.store.capabilities.keepsVisibility !== true) {
    throw unsupported('This store does not keep artifact visibility: create it with keepsVisibility (and run its schema) before using team visibility');
  }
}

/**
 * Change who may see an artifact beyond its owner (ADR 0011). Owner only, like share and delete: `visibility` is a
 * management act and no policy delegates it. Idempotent, and a metadata-only commit (the version does not move).
 */
export async function setArtifactVisibility(
  deps: Deps,
  input: { id: string; by: string; visibility: Visibility },
): Promise<{ meta: ArtifactMeta; changed: boolean }> {
  if (!isVisibility(input.visibility)) throw invalid('visibility is "private" or "team"');
  if (input.visibility === 'team') assertStoreKeepsVisibility(deps);
  return mutate(deps, input.id, async (artifact) => {
    const { changed } = artifact.setVisibility({ visibility: input.visibility, by: input.by });
    // `meta` in the result is what tells mutate to commit a metadata-only change.
    return { meta: artifact.snapshot(), changed };
  }, { bodies: 'none' });
}

/**
 * The owner's artifacts plus every `team` artifact of `org`, newest change first, with the count of everything that
 * matched (ADR 0011). `unsupported` on a store that cannot list them, never a silent fall back to the owner's own.
 */
export async function listVisibleArtifacts(
  deps: Deps,
  input: { owner: string; org?: string; limit?: number },
): Promise<{ items: ArtifactMeta[]; total: number }> {
  if (!deps.store.listVisible) {
    throw unsupported('This store cannot list artifacts beyond the owner\u2019s: create it with keepsVisibility (and run its schema)');
  }
  return deps.store.listVisible({ owner: input.owner, ...(input.org === undefined ? {} : { org: input.org }), limit: input.limit ?? 50 });
}

/** One removal sweep that failed after the artifact's metadata was already gone. */
export interface RemovalFailure {
  /** The port (`comments`, `invites`, ...) or the host hook's `name`. */
  readonly sweep: string;
  readonly message: string;
}

export interface DeleteArtifactResult {
  readonly bodiesDeleted: number;
  /**
   * Present only when at least one sweep failed. The artifact is deleted regardless (a failed sweep
   * never brings it back); `purgeArtifactRemnants` re-runs every sweep and is safe to repeat.
   */
  readonly partial?: readonly RemovalFailure[];
}

/**
 * Every per-artifact sweep, in a fixed order: the optional `removeArtifact` of each port that holds
 * per-artifact data, then the host's hooks. Absent ports and absent methods are skipped, so a host that
 * wires nothing extra sweeps exactly what its adapters implement.
 */
function removalSweeps(deps: Deps): { readonly name: string; readonly run: (id: ArtifactId) => Promise<number | void> }[] {
  const sweeps: { name: string; run: (id: ArtifactId) => Promise<number | void> }[] = [];
  const add = (name: string, port: { removeArtifact?: (id: never) => Promise<number | void> } | undefined) => {
    const fn = port?.removeArtifact;
    if (fn) sweeps.push({ name, run: (id) => fn.call(port, id as never) });
  };
  add('comments', deps.comments);
  add('access', deps.access);
  add('requests', deps.requests);
  add('codes', deps.codes);
  add('invites', deps.invites);
  add('leads', deps.leads);
  add('analytics', deps.analytics);
  add('embedGrants', deps.embedGrants);
  add('grants', deps.caps?.grants);
  add('docs', deps.caps?.docs);
  add('assets', deps.caps?.assets);
  for (const hook of deps.removalHooks ?? []) sweeps.push({ name: hook.name, run: (id) => hook.removeArtifact(id) });
  return sweeps;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Run one sweep, recording a failure instead of throwing: the metadata is gone and cannot be restored. */
async function settle(sweep: string, run: () => Promise<number | void>, partial: RemovalFailure[]): Promise<number> {
  try {
    return (await run()) || 0;
  } catch (error) {
    partial.push({ sweep, message: reason(error) });
    return 0;
  }
}

/** Every sweep runs even when an earlier one failed: one broken store must not strand the others' rows. */
async function sweepAll(deps: Deps, id: ArtifactId, partial: RemovalFailure[]): Promise<number> {
  const bodiesDeleted = await settle('bodies', () => deps.bodies.removeArtifact(id), partial);
  for (const sweep of removalSweeps(deps)) await settle(sweep.name, () => sweep.run(id), partial);
  return bodiesDeleted;
}

export async function deleteArtifact(deps: Deps, input: { id: string; by: string }): Promise<DeleteArtifactResult> {
  return mutate(deps, input.id, async (artifact) => {
    artifact.assertOwner(input.by);
    if (artifact.meta.shareToken) await deps.store.removeShare(artifact.meta.shareToken);
    // State goes before the metadata on purpose: if it fails the artifact is still there and the delete
    // can be retried whole. Everything below runs after the metadata is gone and cannot undo that.
    await deps.state?.removeArtifact?.(artifact.id);
    await deps.store.remove(artifact.id);
    const partial: RemovalFailure[] = [];
    const bodiesDeleted = await sweepAll(deps, artifact.id, partial);
    return partial.length ? { bodiesDeleted, partial } : { bodiesDeleted };
  }, { bodies: 'none' });
}

/**
 * Re-run every removal sweep for an artifact whose metadata is already gone: the follow-up to a
 * `deleteArtifact` that returned `partial`. Host-side only, deliberately not exposed over HTTP or MCP:
 * with the metadata gone there is no owner left to authorise it. Refuses while the artifact still
 * exists, so it cannot be used to strip a live artifact of its comments or state. Idempotent.
 */
export async function purgeArtifactRemnants(deps: Deps, input: { id: string }): Promise<DeleteArtifactResult> {
  const id = asArtifactId(input.id);
  if (await deps.store.get(id)) throw conflict('The artifact still exists; delete it first', { id });
  const partial: RemovalFailure[] = [];
  await settle('state', async () => (await deps.state?.removeArtifact?.(id)) ?? 0, partial);
  const bodiesDeleted = await sweepAll(deps, id, partial);
  return partial.length ? { bodiesDeleted, partial } : { bodiesDeleted };
}

/* ── erasing one person ─────────────────────────────────────────────────── */

export interface RetainedData {
  readonly store: string;
  readonly reason: string;
}

export interface ErasePersonResult {
  /** Rows removed per store and per host hook. A sweep that failed has no entry here; it is in `partial`. */
  readonly removed: Readonly<Record<string, number>>;
  /** Present only when at least one sweep failed. Fix the cause and call `erasePerson` again. */
  readonly partial?: readonly RemovalFailure[];
  /** Wired stores that hold addresses but have no `removePerson`: nothing was erased from them. */
  readonly skipped: readonly string[];
  /**
   * Wired data this function never erases, by design, and why. It may or may not name the person: the kit cannot
   * tell, so the operator has to decide. Never empty.
   */
  readonly retained: readonly RetainedData[];
}

/** The stores that key personal data by address, in sweep order: what grants access goes first. */
function personStores(deps: Deps): [string, { removePerson?: (email: string) => Promise<number> } | undefined][] {
  return [
    ['access', deps.access],
    ['grants', deps.caps?.grants],
    ['codes', deps.codes],
    ['requests', deps.requests],
    ['invites', deps.invites],
    ['leads', deps.leads],
  ];
}

function retainedData(deps: Deps): RetainedData[] {
  const retained: RetainedData[] = [];
  const keep = (wired: unknown, store: string, reason: string) => { if (wired) retained.push({ store, reason }); };
  keep(true, 'comments', 'Comment text, suggested edits, author names, author ids and agent origin are kept. Any of them can hold an address.');
  keep(true, 'artifacts', 'Artifacts, pages and ownership are unchanged. Owner and version author ids are the host\'s principal ids, which can be addresses.');
  keep(true, 'events', 'Activity records and webhook deliveries name the actor by principal id or comment author name.');
  keep(deps.state, 'state', 'State written by pages is kept, including scopes keyed by principal id.');
  keep(deps.caps?.docs, 'docs', 'Documents written by pages are kept, with the principal ids that wrote them.');
  keep(deps.caps?.assets, 'assets', 'Uploaded files are kept, with the principal ids that uploaded them.');
  keep(deps.analytics, 'analytics', 'Viewer keys are opaque and cannot be matched to an address.');
  keep(deps.sender, 'sender', 'The message provider keeps its own records of what it was asked to send.');
  return retained;
}

/**
 * Remove one person's address-keyed data across every artifact: the answer to a "delete my data" request.
 * Host-side only, deliberately not exposed over HTTP, MCP or the CLI: nothing in the kit can tell that a caller is
 * the person, or may act for them. The host authenticates the request first.
 *
 * Artifacts, ownership and comments are never touched. Every sweep runs even when one fails, and it is safe to
 * repeat. The address appears in neither the result nor its failure messages.
 */
export async function erasePerson(deps: Deps, input: { email: string }): Promise<ErasePersonResult> {
  const email = normalizeEmail(input.email);
  // A driver or a host hook may quote its arguments back in an error.
  const quoted = new RegExp([email, encodeURIComponent(email)].map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  const removed: Record<string, number> = {};
  const failures: RemovalFailure[] = [];
  const skipped: string[] = [];
  const sweep = async (name: string, run: () => Promise<number | void>) => {
    const failed: RemovalFailure[] = [];
    const count = await settle(name, run, failed);
    if (failed.length === 0) removed[name] = (removed[name] ?? 0) + count;
    else failures.push(...failed.map((f) => ({ sweep: f.sweep, message: f.message.replace(quoted, '[address]') })));
  };

  for (const [name, port] of personStores(deps)) {
    if (!port) continue;
    if (port.removePerson) await sweep(name, () => port.removePerson!(email));
    else skipped.push(name);
  }
  for (const hook of deps.personRemovalHooks ?? []) await sweep(hook.name, () => hook.removePerson(email));

  return { removed, ...(failures.length ? { partial: failures } : {}), skipped, retained: retainedData(deps) };
}

/* ── read side ──────────────────────────────────────────────────────────── */

export interface ServedArtifact {
  readonly html: string;
  readonly csp: string;
  readonly cacheControl: string;
  readonly frameAncestors: readonly string[];
  /** The page declares runtime capabilities, so a serving adapter should install the capability shim. */
  readonly declaresCapabilities: boolean;
}

export interface ViewTokenClaims {
  readonly id: string;
  readonly exp: number;
  /** Guest frames are tied to the current link and policy revision. */
  readonly share?: { token: string; accessRev: number | null; viewerKey?: string; visitId?: string };
}

export const viewTokenPayload = (claims: ViewTokenClaims): string => claims.share
  ? `v2.${claims.id}.${claims.exp}.${encodeBase64Url(JSON.stringify(claims.share))}`
  : `v1.${claims.id}.${claims.exp}`;

export async function mintViewToken(deps: Deps, claims: ViewTokenClaims): Promise<string> {
  return deps.runtime.signer.sign(viewTokenPayload(claims));
}

/**
 * Serve by staff view token or by share link. Both paths end in the same place: the current (or
 * named) version's HTML and the policy that will constrain it.
 */
export async function serveArtifact(
  deps: Deps,
  request: { kind: 'view'; id: string; token: string | null; version?: number } | { kind: 'share'; token: string },
  options: {
    readonly frameAncestors: readonly string[];
    readonly nowSeconds: number;
    readonly viewTokenTtl: number;
    /**
     * Whether this serve is a page a reader actually received. The driving adapter sets it false for
     * HEAD and for any path that answers without a body (a conditional 304), because counting those
     * turns one visit into two. Default: true.
     */
    readonly recordView?: boolean;
    readonly analytics?: { viewerKey: string; visitId: string };
  },
): Promise<ServedArtifact> {
  const record = options.recordView !== false;
  if (request.kind === 'share') {
    const id = await deps.store.resolveShare(request.token);
    if (!id) throw notFound('Unknown or revoked share link');
    const artifact = await loadForServing(deps, id);
    if (artifact.meta.shareToken !== request.token) throw notFound('Unknown or revoked share link');
    const access = (await deps.access?.get(artifact.id))?.settings ?? DEFAULT_ACCESS;
    if (!accessFor({ owner: artifact.owner, validLink: true, identity: {}, settings: access }).view) throw forbidden('Open this artifact in the authenticated viewer');
    return served(deps, artifact, undefined, [], deps.analytics ? 'private, no-store' : 'private, max-age=60', 'share', record, options.analytics);
  }

  const claims = await verifyViewToken(deps, request.token);
  if (!claims || claims.id !== request.id || claims.exp < options.nowSeconds) {
    throw forbidden('This view link is not valid or has expired; reload the artifact page');
  }
  const artifact = await loadForServing(deps, request.id);
  if (claims.share) {
    const policy = await deps.access?.get(artifact.id);
    if (artifact.meta.shareToken !== claims.share.token || await deps.store.resolveShare(claims.share.token) !== artifact.id || (policy?.rev ?? null) !== claims.share.accessRev) throw forbidden('This share link or its permissions changed; reload the viewer');
  }
  return served(deps, artifact, request.version, options.frameAncestors, 'private, no-store', claims.share ? 'share' : 'staff', record, claims.share ? { viewerKey: claims.share.viewerKey ?? options.analytics?.viewerKey ?? '', visitId: claims.share.visitId ?? options.analytics?.visitId ?? '' } : undefined);
}

/**
 * What a serve actually needs: the metadata plus the ability to resolve one version's body.
 *
 * Serving is a projection, not an aggregate mutation. Rebuilding the whole `Artifact` (`load`) reads
 * every version body, so a page with twenty versions cost twenty fetches per view; a serve wants the
 * metadata and exactly the version it renders. Writes still go through `load`, because a mutation
 * needs the aggregate it is changing.
 */
interface ServingArtifact {
  readonly id: ArtifactId;
  readonly owner: string;
  readonly version: number;
  readonly meta: ArtifactMeta;
  htmlAt(version?: number): Promise<string>;
}

/** Metadata first, then only the requested version's body — lazily, at render time. */
async function loadForServing(deps: Deps, id: string): Promise<ServingArtifact> {
  const parsed = asArtifactId(id);
  const meta = await getArtifactMeta(deps, parsed);
  return {
    id: meta.id,
    owner: meta.owner,
    version: meta.version,
    meta,
    async htmlAt(requestedVersion?: number): Promise<string> {
      const version = requestedVersion ?? meta.version;
      if (!meta.versions.some((entry) => entry.version === version)) throw notFound('No such artifact version', { id, version });
      const html = await deps.bodies.get(bodyKey(parsed, version));
      if (html === null) throw notFound('Artifact body is missing', { id, version });
      return html;
    },
  };
}

async function served(
  deps: Deps,
  artifact: ServingArtifact,
  version: number | undefined,
  frameAncestors: readonly string[],
  cacheControl: string,
  channel: 'share' | 'staff',
  record: boolean,
  analytics?: { viewerKey: string; visitId: string },
): Promise<ServedArtifact> {
  // Resolve the body first: an unknown `?v=` is a 404, not a view of something that was never served.
  const html = await artifact.htmlAt(version);
  const servedVersion = version ?? artifact.version;
  if (record && channel === 'share' && analytics?.viewerKey && analytics.visitId && deps.analytics) {
    try { await deps.analytics.recordView({ artifactId: artifact.id, version: servedVersion, at: deps.runtime.now().toISOString(), ...analytics }); }
    catch { /* Metrics must never prevent an authorized artifact from opening. */ }
  }
  if (record) await recordView(deps, artifact.meta.id, servedVersion, channel);
  return {
    html,
    csp: artifactCsp({
      limits: limitsOf(deps),
      frameAncestors,
      ...(artifact.meta.capabilities?.assets !== undefined ? { assetsSelf: true } : {}),
    }),
    cacheControl,
    frameAncestors,
    declaresCapabilities: Object.keys(artifact.meta.capabilities ?? {}).length > 0,
  };
}

/**
 * One event per served page. It carries the artifact, the version actually rendered and the channel;
 * it cannot carry an IP, a user agent, a referrer or the page itself, because none of those are
 * reachable from here. A failed publish never fails the page: analytics is a side channel.
 */
async function recordView(deps: Deps, id: ArtifactMeta['id'], version: number, channel: 'share' | 'staff'): Promise<void> {
  try {
    await deps.runtime.events.publish([{ type: 'artifact.viewed', id, version, channel }]);
  } catch {
    // Swallowed on purpose — see above.
  }
}

export async function verifyViewToken(deps: Deps, token: string | null): Promise<ViewTokenClaims | null> {
  if (!token) return null;
  // The payload itself contains dots (`v1.<id>.<exp>`), so the signature is the last segment.
  const cut = token.lastIndexOf('.');
  if (cut <= 0) return null;
  const payload = token.slice(0, cut);
  const signature = token.slice(cut + 1);
  if (!payload || !signature) return null;
  const ok = await deps.runtime.signer.verify(payload, signature);
  if (!ok) return null;
  const [version, id, exp, encoded, extra] = payload.split('.');
  // The version prefix is part of what is signed and is matched exactly: a token minted for another
  // purpose (`blob1.<id>.<exp>`) must never parse as a view token for the same artifact.
  if (!id || !exp || !/^\d{1,12}$/.test(exp) || extra) return null;
  if (version === 'v1' && !encoded) return { id, exp: Number(exp) };
  if (version !== 'v2' || !encoded) return null;
  try {
    const share = JSON.parse(decodeBase64Url(encoded));
    if (typeof share.token !== 'string' || !(share.accessRev === null || Number.isInteger(share.accessRev))) return null;
    if (share.viewerKey !== undefined && (typeof share.viewerKey !== 'string' || share.viewerKey.length > 200)) return null;
    if (share.visitId !== undefined && (typeof share.visitId !== 'string' || share.visitId.length > 128)) return null;
    return { id, exp: Number(exp), share };
  } catch { return null; }
}

/* ── shared helpers ─────────────────────────────────────────────────────── */

/** How much of the page history a mutation needs in memory: none of it (share, visibility, delete) or the newest version (update). */
type BodiesNeeded = 'none' | 'latest';

/**
 * Rebuild the aggregate for a write. Metadata always; bodies only as asked. The aggregate never offers a body it
 * was not given for writing, so a partial load cannot overwrite a stored version with an empty page.
 */
async function load(deps: Deps, id: string, bodies: BodiesNeeded): Promise<Artifact> {
  const parsed = asArtifactId(id);
  const meta = await getArtifactMeta(deps, parsed);
  let latest: string | null = null;
  if (bodies === 'latest') {
    latest = await deps.bodies.get(bodyKey(parsed, meta.version));
    if (latest === null) throw notFound('Artifact body is missing', { id, version: meta.version });
  }
  return Artifact.rehydrate({
    ...meta,
    versions: meta.versions.map((v) => ({ ...v, html: v.version === meta.version ? latest : null })),
  });
}

/** Use an operation-owned atomic bundle when supported; preserve the legacy adapter protocol. */
async function persistWithBodies(
  deps: Deps,
  meta: ArtifactMeta,
  bodies: readonly { readonly key: string; readonly html: string }[],
  options: { readonly expectVersion: number | null; readonly expectShareToken?: string | null; readonly expectUpdatedAt?: string },
  events: readonly ArtifactEvent[],
): Promise<void> {
  await commitMutation(deps.store, deps.runtime.events, events, async (batch) => {
    const writeOptions = { ...options, ...batch };
    if (deps.store.putWithBodies) {
      await deps.store.putWithBodies(meta, bodies, writeOptions);
      return;
    }
    // Bodies first: an orphan can be cleaned up, while metadata pointing at no body is unreadable.
    for (const body of bodies) await deps.bodies.put(body.key, body.html);
    await deps.store.put(meta, writeOptions);
  });
}

/** The fallback for a store that cannot compare `updatedAt` inside its write: refuse as a conflict if the row moved. */
async function assertUnchangedSince(deps: Deps, id: ArtifactId, updatedAt: string): Promise<void> {
  const current = await deps.store.get(id);
  if (current && current.updatedAt !== updatedAt) {
    throw conflict('The artifact changed since it was read', { id, currentVersion: current.version });
  }
}

/**
 * How many times `mutate` re-reads and re-applies a change after the store refused the commit because something
 * else wrote first (so up to four attempts in all). See `mutate`.
 */
export const MAX_COMMIT_RETRIES = 3;

/**
 * Read–modify–write around a domain method, with the two guarantees the store can offer:
 * an atomic conditional write where the backend has one, and an in-process lock where it does not.
 *
 * When the store refuses the commit with `conflict` (another writer moved the version, or rotated the share link,
 * between this read and this write), the change is not given up on: the artifact is read again and the same
 * function runs against what is stored now, up to `MAX_COMMIT_RETRIES` more times. A change that still applies
 * cleanly (a share, a visibility change, a title edit that raced a share rotation) therefore succeeds. One that
 * truly conflicts surfaces as `conflict` exactly as before, because the domain re-checks it on the fresh read: an
 * update whose `expectedVersion` is now stale throws from the domain, which is not retried. Only a conflict raised
 * by the commit itself is retried; an error from the function, from the domain or from anything else never is.
 * The function may therefore run more than once, so it must be safe to repeat until it commits: everything the
 * stock use cases do before the commit (a share-index write) is idempotent or harmless to repeat.
 */
async function mutate<T>(
  deps: Deps,
  id: string,
  fn: (artifact: Artifact) => Promise<T>,
  options: { readonly bodies?: BodiesNeeded } = {},
): Promise<T> {
  const bodiesNeeded = options.bodies ?? 'latest';
  const attempt = async (): Promise<{ result: T } | { retry: unknown }> => {
    const artifact = await load(deps, id, bodiesNeeded);
    const before = artifact.version;
    const expectShareToken = artifact.meta.shareToken;
    const expectUpdatedAt = artifact.meta.updatedAt;
    const result = await fn(artifact);
    const events = artifact.pullEvents();
    const guards = { expectVersion: before, expectShareToken, expectUpdatedAt };
    try {
      if (artifact.version !== before || (events.length && result && typeof result === 'object' && 'meta' in (result as Record<string, unknown>))) {
        // The row is looked at again right before it is written, so a store that ignores `expectUpdatedAt` still
        // refuses a stale writer, if narrower than a guard inside the write (a gap of one round trip, not airtight).
        await assertUnchangedSince(deps, artifact.id, expectUpdatedAt);
      }
      if (artifact.version !== before) {
        // Keep this operation's body attached to its metadata until the conditional commit.
        const bodies = artifact.bodies().filter((body) => body.key === bodyKey(artifact.id, artifact.version));
        await persistWithBodies(deps, artifact.snapshot(), bodies, guards, events);
      } else if (events.length && result && typeof result === 'object' && 'meta' in (result as Record<string, unknown>)) {
        await persistWithBodies(deps, artifact.snapshot(), [], guards, events);
      } else {
        await deps.runtime.events.publish(events);
      }
    } catch (error) {
      if (error instanceof DomainError && error.code === 'conflict') return { retry: error };
      throw error;
    }
    return { result };
  };
  const run = async (): Promise<T> => {
    let last: unknown;
    for (let tries = 0; tries <= MAX_COMMIT_RETRIES; tries++) {
      const outcome = await attempt();
      if ('result' in outcome) return outcome.result;
      last = outcome.retry;
    }
    throw last;
  };

  const parsed = asArtifactId(id);
  if (deps.store.capabilities.atomicConditionalWrite || !deps.runtime.lock) return run();
  return deps.runtime.lock(parsed, run);
}

export function toCode(error: unknown): DomainErrorCode | 'internal' {
  if (error instanceof DomainError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? (code as DomainErrorCode) : 'internal';
}

export { conflict, forbidden, notFound, invalid };
