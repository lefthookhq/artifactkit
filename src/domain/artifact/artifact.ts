/**
 * The Artifact aggregate. Everything that must be true of an artifact regardless of where it is
 * stored lives here: version monotonicity, the update guard, size limits, and what "shareable"
 * means. Adapters store state; they never decide it.
 */

import { conflict, forbidden, invalid, notFound } from '../errors.ts';
import { validatePage, type Limits, type PageReport } from '../policy/contract.ts';
import {
  CONTRACT,
  EMPTY_DECLARATION,
  declarationOf,
  mergeDeclaration,
  type DeclaredCapabilities,
  type Declaration,
} from '../capability/registry.ts';
import { privateCapabilities } from '../capability/visibility.ts';

export type ArtifactId = string & { readonly __brand: 'ArtifactId' };

/**
 * Who, beyond the owner, may see and comment on an artifact (ADR 0011). `private` is the owner alone; `team` is a
 * statement for the host's policy to act on. The kit never decides who the team is: `visibilityPolicy` asks the
 * host's `isTeamMember`.
 */
export type Visibility = 'private' | 'team';
export const VISIBILITIES: readonly Visibility[] = Object.freeze(['private', 'team']);
export const isVisibility = (value: unknown): value is Visibility => value === 'private' || value === 'team';

/**
 * `art_` + 16 lowercase base36 characters, as minted here — plus the legacy 22-character base64url
 * form, accepted so adopting this core against an existing store does not mean rewriting keys.
 * Ids are opaque: the domain validates shape, never derives meaning from the prefix.
 */
export const ARTIFACT_ID_PATTERN = /^(art_[a-z0-9]{16}|[A-Za-z0-9_-]{22})$/;

export function asArtifactId(value: string): ArtifactId {
  if (!ARTIFACT_ID_PATTERN.test(value)) throw invalid(`Not an artifact id: ${JSON.stringify(value)}`, { value });
  return value as ArtifactId;
}

/** A version as metadata: no body. Bodies live behind the BodyStore port, keyed `<id>/<version>`. */
export interface VersionSummary {
  readonly version: number;
  readonly bytes: number;
  readonly createdAt: string;
  readonly createdBy: string;
}

/** A version as the aggregate holds it, body included. */
export interface VersionEntry extends VersionSummary {
  readonly html: string;
}

/** What the store keeps beside the bodies. The bodies live in the blob port, keyed `<id>/<version>`. */
export interface ArtifactMeta {
  readonly id: ArtifactId;
  readonly title: string;
  readonly description: string;
  readonly owner: string;
  readonly version: number;
  readonly versions: readonly VersionSummary[];
  readonly shareToken: string | null;
  /**
   * The passphrase on that share link, as a one-way hash. Absent means the link is a bare capability.
   * It lives beside the token and is dropped with it, so a later re-share can never inherit it; the
   * hashing and the proof that a visitor earned are `application/share-password.ts`, which is the
   * only writer.
   */
  readonly sharePasswordHash?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * The runtime capabilities the page declared (ADR 0007), keyed by canonical name. Optional because
   * metadata written before the runtime existed has none, and a store that cannot keep it says so
   * through `StoreCapabilities.keepsRuntimeDeclaration` instead of dropping it silently.
   */
  readonly capabilities?: DeclaredCapabilities;
  /** The Claude runtime contract the page was written against, or null when it declares nothing. */
  readonly contract?: string | null;
  /**
   * The organisation the publisher belonged to when this was published (ADR 0011). Advisory metadata for the
   * host's own authorization: the kit never reads it to authorise anything. Kept only by a store that sets
   * `StoreCapabilities.keepsOwnerOrg`; any other store drops it at publish. Never changes after publish.
   */
  readonly ownerOrg?: string;
  /**
   * Who may see it beyond the owner (ADR 0011). Absent reads as `private`, so nothing stored today becomes
   * readable by an upgrade; `private` is never written, only `team` is. Kept only by a store that sets
   * `StoreCapabilities.keepsVisibility`, which refuses `team` otherwise. The owner changes it with
   * `artifact_visibility`.
   */
  readonly visibility?: Visibility;
}

export type ArtifactEvent =
  | { readonly type: 'artifact.published'; readonly id: ArtifactId; readonly version: number; readonly by: string }
  | {
      readonly type: 'artifact.updated';
      readonly id: ArtifactId;
      readonly version: number;
      /** The version's author. For an accepted suggestion that is whoever proposed it; `acceptedBy` is who let it in. */
      readonly by: string;
      /** The four below are present only when the version came from a suggestion (ADR 0016). */
      readonly via?: 'suggestion';
      readonly suggestionId?: string;
      readonly acceptedBy?: string;
      readonly autoAccepted?: boolean;
    }
  | { readonly type: 'artifact.shared'; readonly id: ArtifactId; readonly by: string }
  | { readonly type: 'artifact.unshared'; readonly id: ArtifactId; readonly by: string }
  /** The owner changed who may see the artifact (ADR 0011). Names the new value only. */
  | { readonly type: 'artifact.visibility_changed'; readonly id: ArtifactId; readonly by: string; readonly visibility: Visibility }
  /**
   * The passphrase on a live share link was set, replaced or removed. Names no secret: the hash is
   * metadata and a subscriber reads the artifact if it needs to know that the link is protected.
   */
  | { readonly type: 'artifact.share.protected'; readonly id: ArtifactId; readonly by: string; readonly passwordProtected: boolean }
  /**
   * A page was served. Deliberately has no `by`: a reader is not an actor, and there is nowhere on
   * this event to put an IP, a user agent or a referrer — which is the point. `channel` says whether
   * the traffic arrived on a public share link or on a staff view.
   */
  | {
      readonly type: 'artifact.viewed';
      readonly id: ArtifactId;
      readonly version: number;
      readonly channel: 'share' | 'staff';
    }
  /** A state key changed. The value is NOT in the event — a subscriber reads it if it wants it. */
  | {
      readonly type: 'artifact.state.changed';
      readonly id: ArtifactId;
      readonly scope: string;
      readonly key: string;
      readonly bytes: number;
      readonly by: string;
    }
  /**
   * A `db` document changed. Like state events it names the path and the new version and never the
   * value: the chrome re-reads what it is allowed to see and pushes snapshots to the page.
   */
  | {
      readonly type: 'artifact.data.changed';
      readonly id: ArtifactId;
      readonly path: string;
      /** The document's version after the write; 0 for a delete. */
      readonly version: number;
      readonly deleted?: boolean;
      readonly by: string;
    }
  /**
   * An asset was stored or removed (ADR 0007, `assets`). Names the asset, its type and its size and
   * never carries a byte: the log is for "what happened", the blob route is for the content.
   */
  | {
      readonly type: 'artifact.asset.uploaded';
      readonly id: ArtifactId;
      readonly assetId: string;
      readonly contentType: string;
      readonly bytes: number;
      readonly by: string;
    }
  | { readonly type: 'artifact.asset.deleted'; readonly id: ArtifactId; readonly assetId: string; readonly by: string }
  | {
      readonly type: 'comment.thread.created';
      readonly id: ArtifactId;
      readonly threadId: string;
      readonly by: string;
      /** `'agent'` when the comment carries a declared origin (ADR 0010). Absent for a human comment. */
      readonly via?: 'agent';
      /** The comment proposes an edit (ADR 0016). Names the suggestion; the edits are never in an event. */
      readonly kind?: 'suggestion';
      readonly suggestionId?: string;
    }
  | {
      readonly type: 'comment.thread.resolved';
      readonly id: ArtifactId;
      readonly threadId: string;
      readonly by: string;
      readonly re?: boolean;
      /** Accepting a suggestion resolved it. */
      readonly via?: 'suggestion';
    }
  | {
      readonly type: 'comment.created';
      readonly id: ArtifactId;
      readonly threadId: string;
      readonly by: string;
      readonly via?: 'agent';
      readonly kind?: 'suggestion';
      readonly suggestionId?: string;
    }
  /**
   * What became of a suggestion (ADR 0016). Ids, a version and a status, never the edits or the reason: a webhook
   * endpoint may be read by people who cannot open the artifact.
   */
  | {
      readonly type: 'comment.suggestion.accepted';
      readonly id: ArtifactId;
      readonly threadId: string;
      readonly suggestionId: string;
      /** The version it became. */
      readonly version: number;
      readonly by: string;
    }
  | {
      readonly type: 'comment.suggestion.rejected';
      readonly id: ArtifactId;
      readonly threadId: string;
      readonly suggestionId: string;
      readonly by: string;
    }
  | {
      readonly type: 'comment.suggestion.stale';
      readonly id: ArtifactId;
      readonly threadId: string;
      readonly suggestionId: string;
      /** The version it no longer applies to. */
      readonly version: number;
      /** Always `system`: nobody decided this, the page moved on. */
      readonly by: string;
    };

export interface CreateInput {
  readonly id: ArtifactId;
  readonly title: string;
  readonly description?: string;
  readonly html: string;
  readonly owner: string;
  readonly now: Date;
  readonly limits: Limits;
  /** Raw, unvalidated declaration from the publisher; validated here. */
  readonly capabilities?: unknown;
  readonly contract?: unknown;
  /** Advisory owner organisation (ADR 0011); the application layer passes it only to a store that keeps it. */
  readonly ownerOrg?: string;
  /** Stamped at publish (ADR 0011). Only `team` is stored; `private` is what an absent field means. */
  readonly visibility?: Visibility;
  /**
   * Replaces the kit's page validator (`validatePage`). Injected by the application layer from the host's
   * page policy, never read from a request; omitted means today's validator.
   */
  readonly validate?: (html: string, limits: Limits) => PageReport;
}

/** Where an accepted suggestion's version came from, for its event. */
export interface AcceptedSuggestion {
  readonly id: string;
  readonly acceptedBy: string;
  readonly autoAccepted: boolean;
}

export interface UpdateInput {
  /** Capability checked by the application layer, never taken from untrusted request data. */
  readonly editorAuthorized?: boolean;
  readonly expectedVersion: number;
  readonly by: string;
  readonly now: Date;
  readonly limits: Limits;
  readonly title?: string;
  readonly description?: string;
  /** Either whole new HTML, or ordered string replacements against the current version. */
  readonly html?: string;
  readonly edits?: readonly { readonly oldStr: string; readonly newStr: string }[];
  /**
   * The three gestures (ADR 0007): `undefined` carries the stored set forward, `{}` clears it, and a
   * non-empty object is the full new set.
   */
  readonly capabilities?: unknown;
  readonly contract?: unknown;
  /**
   * The caller already proved they may write this artifact by another route (an `admin` grant). The
   * application layer sets it after checking the level; every other path leaves it false and the
   * owner rule applies.
   */
  readonly authorised?: boolean;
  /** This version is an accepted suggestion: `by` is its proposer, and the event says who accepted it. */
  readonly suggestion?: AcceptedSuggestion;
  /** As on `CreateInput`: the host's page validator, applied to the page AFTER any `edits` are applied. */
  readonly validate?: (html: string, limits: Limits) => PageReport;
}

/**
 * A version as the aggregate holds it while it works: the summary, and the body only when the caller loaded it.
 * A use case that does not read a page (share, visibility) or reads only the newest one never fetches the
 * others, so the aggregate can be rehydrated with `html: null` for the versions it was not given. Asking such a
 * version for its body is a programming error and throws; `bodies()` never offers one for writing.
 */
export type StoredVersion = VersionSummary & { readonly html: string | null };

interface ArtifactState extends Omit<ArtifactMeta, 'versions'> {
  readonly versions: readonly StoredVersion[];
}

/** What `Artifact.change` did. `version` is the entry it minted, or null when the update was metadata only or a no-op. */
export interface ChangeResult {
  readonly version: VersionEntry | null;
  /** Whether anything at all changed (a new version, or a title, description or declaration). */
  readonly changed: boolean;
}

export class Artifact {
  readonly id: ArtifactId;
  #state: ArtifactState;
  #events: ArtifactEvent[] = [];

  private constructor(state: ArtifactState) {
    this.id = state.id;
    this.#state = state;
  }

  /* ── construction ─────────────────────────────────────────────────────── */

  static create(input: CreateInput): Artifact {
    const title = normaliseTitle(input.title);
    const page = (input.validate ?? validatePage)(input.html, input.limits);
    const now = input.now.toISOString();
    const declared = mergeDeclaration(EMPTY_DECLARATION, {
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.contract === undefined ? {} : { contract: input.contract }),
    });
    const declaresAny = Object.keys(declared.capabilities).length > 0;
    const artifact = new Artifact({
      id: input.id,
      title,
      description: (input.description ?? '').slice(0, input.limits.maxDescriptionChars),
      owner: input.owner,
      version: 1,
      versions: [{ version: 1, html: input.html, bytes: page.bytes, createdAt: now, createdBy: input.owner }],
      shareToken: null,
      createdAt: now,
      updatedAt: now,
      ...(input.ownerOrg === undefined ? {} : { ownerOrg: input.ownerOrg }),
      ...(input.visibility === 'team' ? { visibility: 'team' as const } : {}),
      // Pages that declare nothing keep the exact metadata shape they always had.
      ...(declaresAny || declared.contract ? { capabilities: declared.capabilities, contract: declared.contract ?? CONTRACT } : {}),
    });
    artifact.#events.push({ type: 'artifact.published', id: input.id, version: 1, by: input.owner });
    return artifact;
  }

  /** Build the aggregate from metadata and as many bodies as the caller loaded (`html: null` marks one it did not). */
  static rehydrate(state: ArtifactState): Artifact {
    if (state.version !== state.versions.length || state.versions.at(-1)?.version !== state.version) {
      throw invalid('Stored artifact is inconsistent: version does not match its version list', { id: state.id });
    }
    return new Artifact(state);
  }

  /* ── read ─────────────────────────────────────────────────────────────── */

  get meta(): ArtifactMeta {
    return this.snapshot();
  }

  get version(): number {
    return this.#state.version;
  }

  get owner(): string {
    return this.#state.owner;
  }

  htmlAt(version?: number): string {
    const wanted = version ?? this.#state.version;
    const entry = this.#state.versions.find((v) => v.version === wanted);
    if (!entry) throw notFoundVersion(this.#state.id, wanted);
    if (entry.html === null) throw new Error(`Artifact ${this.#state.id} version ${wanted} was not loaded`);
    return entry.html;
  }

  assertOwner(caller: string): void {
    if (caller !== this.#state.owner) {
      throw forbidden('Only the owner may change or share this artifact', { id: this.#state.id, owner: this.#state.owner });
    }
  }

  /* ── behaviour ────────────────────────────────────────────────────────── */

  /**
   * Optimistic concurrency, enforced in the domain. `expectedVersion` is not advisory: a caller that
   * read version 3 and writes against a version 4 artifact is refused with the current version, so
   * an agent that got distracted never silently overwrites someone's edits.
   */
  update(input: UpdateInput): VersionEntry {
    const prepared = this.#prepareUpdate(input);
    return this.#mint(input, prepared);
  }

  /**
   * `update`, except that only a change to the page or its declaration mints a version. A title or description
   * alone is a metadata-only change: same version, same bodies, the new text on the row, and `artifact.updated`
   * carrying the unchanged version. An update that changes nothing (same page, same text, same declaration)
   * changes nothing and emits nothing. The guards are `update`'s: the owner rule and `expectedVersion` are
   * enforced for every kind of change, so a stale caller is refused whether or not it would have minted.
   */
  change(input: UpdateInput): ChangeResult {
    const prepared = this.#prepareUpdate(input);
    const pageChanged = prepared.html !== this.htmlAt();
    const declarationChanged = prepared.declared !== null && !sameDeclaration(prepared.declared, declarationOf(this.#state));
    if (pageChanged || declarationChanged) return { version: this.#mint(input, prepared), changed: true };

    const title = input.title === undefined ? this.#state.title : normaliseTitle(input.title);
    const description = input.description === undefined ? this.#state.description : input.description.slice(0, input.limits.maxDescriptionChars);
    if (title === this.#state.title && description === this.#state.description) return { version: null, changed: false };
    // Strictly later than what is stored, even on a coarse or fixed clock: `updatedAt` is the only thing a store can
    // compare to notice that a change which kept the version happened (`ArtifactWriteOptions.expectUpdatedAt`).
    const previous = Date.parse(this.#state.updatedAt);
    const stamp = new Date(Number.isFinite(previous) ? Math.max(input.now.getTime(), previous + 1) : input.now.getTime()).toISOString();
    this.#state = { ...this.#state, title, description, updatedAt: stamp };
    this.#events.push({ type: 'artifact.updated', id: this.#state.id, version: this.#state.version, by: input.by });
    return { version: null, changed: true };
  }

  /** The guards and the page every update shares: who may write, against which version, and what the page would become. */
  #prepareUpdate(input: UpdateInput): { html: string; bytes: number; declared: Declaration | null } {
    // Two routes prove the caller may write without being the owner: an `admin` capability grant
    // (`authorised`, ADR 0007) and a collaboration editor (`editorAuthorized`, ADR 0006). Both are set only
    // by the application layer after it derived the level; the aggregate never trusts request data.
    if (input.authorised !== true && input.editorAuthorized !== true) this.assertOwner(input.by);
    if (input.expectedVersion !== this.#state.version) {
      throw conflict('The artifact changed since it was read; re-read it and retry', {
        id: this.#state.id,
        expectedVersion: input.expectedVersion,
        currentVersion: this.#state.version,
      });
    }

    const html = input.html !== undefined ? input.html : applyEdits(this.htmlAt(), input.edits ?? []);
    const page = (input.validate ?? validatePage)(html, input.limits);
    const declared =
      input.capabilities === undefined && input.contract === undefined
        ? null
        : mergeDeclaration(declarationOf(this.#state), {
            ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
            ...(input.contract === undefined ? {} : { contract: input.contract }),
          });
    if (declared && this.#state.shareToken) {
      const blocked = privateCapabilities(declared.capabilities);
      if (blocked.length > 0) throw refuseShared(this.#state.id, blocked, 'declare');
    }
    return { html, bytes: page.bytes, declared };
  }

  #mint(input: UpdateInput, prepared: { html: string; bytes: number; declared: Declaration | null }): VersionEntry {
    const { html, bytes, declared } = prepared;
    const now = input.now.toISOString();
    const entry: VersionEntry = {
      version: this.#state.version + 1,
      html,
      bytes,
      createdAt: now,
      createdBy: input.by,
    };

    this.#state = {
      ...this.#state,
      title: input.title === undefined ? this.#state.title : normaliseTitle(input.title),
      description:
        input.description === undefined
          ? this.#state.description
          : input.description.slice(0, input.limits.maxDescriptionChars),
      version: entry.version,
      versions: [...this.#state.versions, entry],
      updatedAt: now,
      ...(declared
        ? Object.keys(declared.capabilities).length === 0 && declared.contract === null
          ? { capabilities: {}, contract: null }
          : { capabilities: declared.capabilities, contract: declared.contract ?? CONTRACT }
        : {}),
    };
    this.#events.push({ type: 'artifact.updated', id: this.#state.id, version: entry.version, by: input.by,
      ...(input.suggestion
        ? { via: 'suggestion' as const, suggestionId: input.suggestion.id, acceptedBy: input.suggestion.acceptedBy, autoAccepted: input.suggestion.autoAccepted }
        : {}) });
    return entry;
  }

  /** Idempotent: sharing an already-shared artifact keeps the existing link rather than breaking it. */
  share(input: { token: string; by: string }): { token: string; changed: boolean } {
    const blocked = privateCapabilities(this.#state.capabilities);
    if (blocked.length > 0) throw refuseShared(this.#state.id, blocked, 'share');
    if (this.#state.shareToken === input.token) return { token: input.token, changed: false };
    this.#state = { ...this.#state, shareToken: input.token };
    this.#events.push({ type: 'artifact.shared', id: this.#state.id, by: input.by });
    return { token: input.token, changed: true };
  }

  unshare(input: { by: string }): { changed: boolean } {
    if (this.#state.shareToken === null) return { changed: false };
    // The passphrase protects the link, so it goes with the link: leaving it behind would silently
    // attach an old secret to the next one.
    this.#state = { ...this.#state, shareToken: null, sharePasswordHash: undefined };
    this.#events.push({ type: 'artifact.unshared', id: this.#state.id, by: input.by });
    return { changed: true };
  }

  /**
   * Put a passphrase on the current link, or clear it with `hash: null`. Refused when there is no
   * link: a hash with no token is state nothing can serve.
   *
   * It emits its own event rather than `artifact.shared`: the link does not change (same URL, same
   * permissions), and a `share.created` would tell subscribers — and any email built on it — that a
   * new link had been minted.
   */
  protectShare(input: { hash: string | null; by: string }): { changed: boolean } {
    if (this.#state.shareToken === null) {
      throw invalid('This artifact has no share link to protect: share it first.', { id: this.#state.id });
    }
    if ((this.#state.sharePasswordHash ?? null) === input.hash) return { changed: false };
    this.#state = { ...this.#state, sharePasswordHash: input.hash ?? undefined };
    this.#events.push({
      type: 'artifact.share.protected',
      id: this.#state.id,
      by: input.by,
      passwordProtected: input.hash !== null,
    });
    return { changed: true };
  }

  /**
   * Change who may see this beyond the owner (ADR 0011). Owner only: no policy delegates it. Idempotent: setting what is already true changes nothing and
   * emits nothing. `private` removes the field instead of storing it, so a private artifact's metadata has the
   * exact shape it always had.
   */
  setVisibility(input: { visibility: Visibility; by: string }): { changed: boolean } {
    if (!isVisibility(input.visibility)) throw invalid('visibility is "private" or "team"');
    this.assertOwner(input.by);
    const current: Visibility = this.#state.visibility ?? 'private';
    if (current === input.visibility) return { changed: false };
    const { visibility: _previous, ...rest } = this.#state;
    this.#state = input.visibility === 'team' ? { ...rest, visibility: 'team' } : rest;
    this.#events.push({ type: 'artifact.visibility_changed', id: this.#state.id, by: input.by, visibility: input.visibility });
    return { changed: true };
  }

  /* ── events ───────────────────────────────────────────────────────────── */

  /** Drains the events this aggregate instance produced. The store must succeed before they publish. */
  pullEvents(): ArtifactEvent[] {
    const events = this.#events;
    this.#events = [];
    return events;
  }

  /* ── persistence helpers (shape only, no I/O) ─────────────────────────── */

  /** Child rows an adapter should write for this aggregate, keyed by the blob port's key shape. */
  bodies(): { key: string; html: string }[] {
    return this.#state.versions.flatMap((v) => (v.html === null ? [] : [{ key: bodyKey(this.#state.id, v.version), html: v.html }]));
  }

  /** Meta to persist, without the bodies: the version list keeps bytes and timestamps only. */
  snapshot(): ArtifactMeta {
    return {
      ...this.#state,
      versions: this.#state.versions.map((v) => ({
        version: v.version,
        bytes: v.bytes,
        createdAt: v.createdAt,
        createdBy: v.createdBy,
      })),
    };
  }
}

export const bodyKey = (id: ArtifactId, version: number): string => `${id}/${version}`;

/** A declaring artifact is organisation-internal (see `capability/visibility.ts`); the message names the way out.
 * Both messages say "public link" and the share one says it can never be shared that way: callers and tests match on both phrasings. */
function refuseShared(id: ArtifactId, names: readonly string[], act: 'declare' | 'share') {
  const list = names.join(', ');
  return act === 'share'
    ? forbidden(
        `This artifact declares ${list}, which keeps it internal: a public share link is refused, so it can never be shared by public link. ` +
          'Publish a copy without that capability to share it, or give people access through grants.',
        { id, capabilities: [...names] },
      )
    : forbidden(
        `${list} cannot be declared on an artifact that has a public link (share link). Unshare it first (artifact_unshare), then declare it.`,
        { id, capabilities: [...names] },
      );
}

/** A `not_found` domain error, so every adapter (HTTP, MCP, a host's own handler) maps it like any other. The message is unchanged from when this was a plain error carrying `code`. */
export function notFoundVersion(id: ArtifactId, version: number) {
  return notFound(`Artifact ${id} has no version ${version}`);
}

/** Declarations are small plain JSON: compare them by value, independent of key order. */
function sameDeclaration(a: Declaration, b: Declaration): boolean {
  return a.contract === b.contract && stable(a.capabilities) === stable(b.capabilities);
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function normaliseTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) throw invalid('A title is required');
  return trimmed.slice(0, 120);
}

/**
 * Ordered literal replacements — the shape agents use to fix one paragraph without resending the
 * whole page. Each must match exactly once; zero or several matches is a refusal, not a guess.
 */
function applyEdits(html: string, edits: readonly { oldStr: string; newStr: string }[]): string {
  let out = html;
  for (const [i, edit] of edits.entries()) {
    if (edit.oldStr.length === 0) throw invalid(`Edit ${i + 1} has an empty oldStr`);
    const first = out.indexOf(edit.oldStr);
    if (first === -1) throw invalid(`Edit ${i + 1} did not match anything in the current version`, { index: i });
    if (out.indexOf(edit.oldStr, first + edit.oldStr.length) !== -1) {
      throw invalid(`Edit ${i + 1} matches more than once; include more context`, { index: i });
    }
    out = out.slice(0, first) + edit.newStr + out.slice(first + edit.oldStr.length);
  }
  return out;
}
