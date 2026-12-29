/**
 * Suggestions: propose, preview, accept, reject, withdraw (ADR 0016 section 4, ADR 0017 section 3).
 *
 * A suggestion is a comment carrying a patch. Proposing never touches the page. Accepting is the only way it becomes a
 * version, it is always a person's act, and it goes through `updateArtifact` like any other edit, so the version guard,
 * the page policy and the write gate are the ones every edit meets.
 *
 * Off unless `Deps.suggestions` is set. Turning it on changes one thing about people who already have access: an
 * email grant of `editor` with no `editMode` now means `suggest`. Give an editor who should keep publishing
 * `editMode: 'direct'`.
 *
 * Who may do what, worked out from live settings on every call:
 *
 *   propose   the owner; staff the host's `ArtifactPolicy` admits to `suggest` or `write`; whoever holds an `editor`
 *             email grant in force. Never a viewer, a commenter, or somebody who only has the link.
 *   decide    the owner; staff the policy admits to `write`, or whose `editor` grant is `direct`. Never a guest, and
 *             never the person who proposed it.
 */

import { asArtifactId, bodyKey, type ArtifactEvent, type ArtifactId, type ArtifactMeta } from '../domain/artifact/artifact.ts';
import { activeGrant, effectiveRole, maySuggest, readAccess } from '../domain/access.ts';
import { editForBlock, readBlock, type EditableBlock } from '../domain/comment/block-edit.ts';
import type { CommentOrigin } from '../domain/comment/origin.ts';
import {
  DEFAULT_SUGGESTION_LIMITS, applySuggestionEdits, assertRoomForSuggestion, parseSuggestionId, statusAt, suggestionExpiresAt, suggestionOf,
  validateRejectReason, validateSuggestionEdits,
  type Suggestion, type SuggestionHunk, type SuggestionLimits, type SuggestionStatus,
} from '../domain/comment/suggestion.ts';
import { CommentThread, MAX_COMMENT_CHARS, asThreadId, type CommentEntry, type SuggestionDecision, type ThreadState } from '../domain/comment/thread.ts';
import { DomainError, conflict, forbidden, invalid, notFound, unsupported } from '../domain/errors.ts';
import { DEFAULT_LIMITS, validatePage } from '../domain/policy/contract.ts';
import { updateArtifact, type Deps } from './artifacts.ts';
import { commitMutation } from './events.ts';
import { pageValidator } from './page-policy.ts';
import type { PolicyPrincipal } from './policy.ts';
import { assertWritesOpen } from './write-gate.ts';

/** Who a caller is, as far as suggestions need to know. The host answers; nothing here comes from the request body. */
export interface SuggestionIdentity {
  /** A `guest` can propose with a grant and can never accept or reject, whatever the policy or the grant says. */
  readonly kind: 'guest' | 'staff';
  /** The address the host has verified for this caller. Matched against the artifact's email grants. */
  readonly verifiedEmail?: string;
}

export interface SuggestionOptions {
  /**
   * Tie an authenticated principal to a verified address, so an `editor` email grant counts. Absent: every principal
   * is staff with no address, and only the owner and the `ArtifactPolicy` decide. Answer `null` for somebody the host
   * does not know, who can then do nothing here.
   */
  readonly identify?: (input: { readonly principal: PolicyPrincipal; readonly meta: ArtifactMeta }) => SuggestionIdentity | null | Promise<SuggestionIdentity | null>;
  /** Change a bound. Anything left out keeps `DEFAULT_SUGGESTION_LIMITS`. */
  readonly limits?: Partial<SuggestionLimits>;
}

/** What one caller may do with suggestions on one artifact. */
export interface SuggestionAuthority {
  readonly read: boolean;
  readonly propose: boolean;
  /** Accept or reject. Accepting also requires not being the proposer, which is checked against the suggestion. */
  readonly decide: boolean;
}

/** A suggestion as its author and its reviewers see it. No principal ids: a guest's agent reads this. */
export interface SuggestionSummary {
  readonly id: string;
  readonly artifactId: string;
  readonly threadId: string;
  readonly status: SuggestionStatus;
  readonly baseVersion: number;
  readonly resultVersion: number | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly reason: string | null;
}

export interface SuggestionPreview {
  readonly id: string;
  readonly threadId: string;
  readonly status: SuggestionStatus;
  readonly baseVersion: number;
  /** Send this back as `expectedVersion` when accepting: it is the version this preview was worked out against. */
  readonly currentVersion: number;
  /** Would accepting it now work? */
  readonly applies: boolean;
  /** Set when it applies to a later version than the one it was written against. */
  readonly rebasedFrom?: number;
  /** Why it does not apply. */
  readonly problem?: string;
  /** Zero-based index of the edit that no longer matches. */
  readonly failingEdit?: number;
  /** Plain text. When the suggestion does not apply these show it against `baseVersion`, as it was written. */
  readonly hunks: readonly SuggestionHunk[];
}

type Caller = PolicyPrincipal;

const limitsOf = (deps: Pick<Deps, 'suggestions'>): SuggestionLimits => {
  const given = Object.entries(deps.suggestions?.limits ?? {}).filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  return { ...DEFAULT_SUGGESTION_LIMITS, ...Object.fromEntries(given) };
};

function assertEnabled(deps: Deps): SuggestionOptions {
  if (!deps.suggestions) throw unsupported('This deployment does not take suggestions');
  if (deps.comments.keepsSuggestions !== true) {
    throw unsupported('This comment store does not keep suggestions: create it with keepsSuggestions (and run its schema), or use a store that does');
  }
  return deps.suggestions;
}

export async function suggestionAuthority(deps: Deps, input: { readonly principal: Caller; readonly meta: ArtifactMeta; readonly tool: string }): Promise<SuggestionAuthority> {
  const { principal, meta, tool } = input;
  const nothing: SuggestionAuthority = { read: false, propose: false, decide: false };
  if (!deps.suggestions) return nothing;
  if (meta.owner === principal.id) return { read: true, propose: true, decide: true };

  const identity: SuggestionIdentity | null = deps.suggestions.identify ? await deps.suggestions.identify({ principal, meta }) : { kind: 'staff' };
  if (!identity) return nothing;
  // Anything but a plain "staff" is a guest: a host that forgets the field must not hand out the right to accept.
  const guest = identity.kind !== 'staff';

  const now = deps.runtime.now();
  const stored = identity.verifiedEmail && deps.access ? await deps.access.get(meta.id) : null;
  const settings = stored ? readAccess(stored.settings) : null;
  const email = identity.verifiedEmail?.toLowerCase();
  // Unsharing takes everyone's access away, named or not, so a grant counts only while the artifact has a live link.
  const live = meta.shareToken !== null;
  const grant = settings && email && live ? activeGrant(settings, email, now) : undefined;
  const editor = settings !== null && email !== undefined && maySuggest({ owner: meta.owner, validLink: live, identity: { verifiedEmail: email }, settings, now });

  const policy = async (action: 'read' | 'suggest' | 'write') => (await deps.policy?.authorize({ principal, action, meta, tool })) === true;
  if (guest) return { read: grant !== undefined || await policy('read'), propose: editor, decide: false };
  const write = await policy('write');
  const decide = write || (editor && effectiveRole(grant!, 'suggest') === 'editor');
  const propose = decide || editor || await policy('suggest');
  return { read: propose || grant !== undefined || await policy('read'), propose, decide };
}

/** The artifact and what the caller may do to it. Somebody who may not even read it gets the answer for a missing id. */
async function authorised(deps: Deps, artifactId: string, principal: Caller, tool: string): Promise<{ meta: ArtifactMeta; may: SuggestionAuthority }> {
  assertEnabled(deps);
  const meta = await deps.store.get(asArtifactId(artifactId));
  const may = meta ? await suggestionAuthority(deps, { principal, meta, tool }) : null;
  if (!meta || !may?.read) throw notFound('No such artifact', { id: artifactId });
  return { meta, may };
}

const pageAt = async (deps: Deps, meta: ArtifactMeta, version: number): Promise<string> => {
  const html = await deps.bodies.get(bodyKey(meta.id, version));
  if (html === null) throw notFound('Artifact body is missing', { id: meta.id, version });
  return html;
};

/** What the page would become, checked by the validator an update would meet. Throws `invalid` like an update does. */
function applyAndCheck(deps: Deps, html: string, edits: Suggestion['edits']): SuggestionHunk[] {
  const applied = applySuggestionEdits(html, edits);
  (pageValidator(deps.pages) ?? validatePage)(applied.html, deps.limits ?? DEFAULT_LIMITS);
  return applied.hunks;
}

/** Serialise one artifact's suggestions where the runtime has a lock. Not the artifact's own key: accepting takes that one inside this. */
const exclusively = <T>(deps: Deps, id: ArtifactId, fn: () => Promise<T>): Promise<T> =>
  deps.runtime.lock ? deps.runtime.lock(`suggestions:${id}`, fn) : fn();

interface Found { readonly thread: ThreadState; readonly comment: CommentEntry; readonly suggestion: Suggestion }

/** A suggestion of ANOTHER artifact is the same `not_found` as one that does not exist, as it is for threads. */
async function find(deps: Deps, artifactId: string, suggestionId: string): Promise<Found> {
  const missing = notFound('No such suggestion', { id: suggestionId });
  let ids: ReturnType<typeof parseSuggestionId>;
  try { ids = parseSuggestionId(suggestionId); } catch { throw missing; }
  const thread = await deps.comments.getThread(asThreadId(ids.threadId));
  const comment = thread?.artifactId === artifactId ? thread.comments.find((c) => c.id === ids.commentId) : undefined;
  const suggestion = comment && suggestionOf(comment);
  if (!thread || !comment || !suggestion || suggestion.id !== suggestionId) throw missing;
  return { thread, comment, suggestion };
}

/** The status today: expiry by the clock, `stale` by trying the edits on the current page. Writes nothing. */
async function currentStatus(deps: Deps, meta: ArtifactMeta, found: { comment: CommentEntry; suggestion: Suggestion }, page: () => Promise<string>): Promise<SuggestionStatus> {
  const status = statusAt(found.comment, found.suggestion, deps.runtime.now(), limitsOf(deps));
  if (status !== 'pending' || found.suggestion.baseVersion === meta.version) return status;
  try { applySuggestionEdits(await page(), found.suggestion.edits); return 'pending'; }
  catch (error) { if (error instanceof DomainError && error.code === 'invalid') return 'stale'; throw error; }
}

const once = <T>(fn: () => Promise<T>): (() => Promise<T>) => { let value: Promise<T> | undefined; return () => (value ??= fn()); };

/**
 * Threads with each suggestion's status as it is now, so a list never shows as open what can no longer be accepted.
 * Threads without a pending suggestion come back as they are, and cost no extra read.
 */
export async function withCurrentSuggestions(deps: Deps, artifactId: string, threads: ThreadState[]): Promise<ThreadState[]> {
  const pending = (comment: CommentEntry) => suggestionOf(comment)?.status === 'pending';
  if (!threads.some((thread) => thread.comments.some(pending))) return threads;
  const meta = await deps.store.get(asArtifactId(artifactId));
  if (!meta) return threads;
  const page = once(() => pageAt(deps, meta, meta.version));
  return Promise.all(threads.map(async (thread) => {
    if (!thread.comments.some(pending)) return thread;
    return { ...thread, comments: await Promise.all(thread.comments.map(async (comment) => {
      const suggestion = suggestionOf(comment);
      if (suggestion?.status !== 'pending') return comment;
      const status = await currentStatus(deps, meta, { comment, suggestion }, page);
      return status === 'pending' ? comment : { ...comment, suggestion: { ...suggestion, status } };
    })) };
  }));
}

function summarise(deps: Deps, artifactId: string, threadId: string, comment: CommentEntry, status?: SuggestionStatus): SuggestionSummary {
  const suggestion = suggestionOf(comment)!;
  return {
    id: suggestion.id, artifactId, threadId, status: status ?? suggestion.status, baseVersion: suggestion.baseVersion, resultVersion: suggestion.resultVersion,
    createdAt: comment.createdAt, expiresAt: suggestionExpiresAt(comment, limitsOf(deps)), decidedAt: suggestion.decidedAt, reason: suggestion.reason,
  };
}

export interface ProposeSuggestionInput {
  readonly artifactId: string;
  readonly principal: Caller;
  /** Shown as the comment's author. Defaults to the principal's label, never their id. */
  readonly authorName?: string;
  /** Why: the comment's text. */
  readonly body: string;
  readonly baseVersion: number;
  /** Exact replacements. Give these or `replace`, not both. */
  readonly edits?: unknown;
  /** "This block should say …": the kit finds the exact edit. `anchorId` is the id the element picker reports. */
  readonly replace?: { readonly anchorId: string; readonly text: string };
  /** Attach to this thread. Absent opens a page thread, or one on the block when `replace` is used. */
  readonly threadId?: string;
  readonly origin?: CommentOrigin | null;
  /** What is asking, for the host's policy. */
  readonly tool?: string;
}

export async function proposeSuggestion(deps: Deps, input: ProposeSuggestionInput): Promise<{ suggestion: SuggestionSummary; thread: ThreadState }> {
  const { meta, may } = await authorised(deps, input.artifactId, input.principal, input.tool ?? 'suggestion_propose');
  if (!may.propose) throw forbidden('You cannot suggest edits to this artifact');
  const limits = limitsOf(deps);
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (body === '' || body.length > MAX_COMMENT_CHARS) throw invalid(`Say why, in 1 to ${MAX_COMMENT_CHARS} characters`);
  if (!Number.isSafeInteger(input.baseVersion) || !meta.versions.some((v) => v.version === input.baseVersion)) {
    throw invalid('baseVersion must be a version of this artifact: read it first and pass the version you saw', { baseVersion: input.baseVersion ?? null, currentVersion: meta.version });
  }
  const html = await pageAt(deps, meta, input.baseVersion);
  if ((input.edits === undefined) === (input.replace === undefined)) throw invalid('Send `edits`, or `replace` with an element and its new text');
  // One edit cap at propose and at accept: a host that lowered `maxEdits` must not collect suggestions it cannot apply.
  const cap = { ...limits, maxEdits: Math.min(limits.maxEdits, (deps.limits ?? DEFAULT_LIMITS).maxEdits) };
  const edits = validateSuggestionEdits(input.replace ? [editForBlock(html, input.replace.anchorId, input.replace.text)] : input.edits, cap);
  applyAndCheck(deps, html, edits);

  const proposal = {
    authorId: input.principal.id,
    authorName: input.authorName?.trim() || input.principal.label?.trim() || 'Collaborator',
    body,
    origin: input.origin ?? null,
    suggestion: { baseVersion: input.baseVersion, edits },
  };
  return exclusively(deps, meta.id, async () => {
    const threads = await deps.comments.listThreads(meta.id);
    const now = deps.runtime.now();
    // Counted as they are now: one whose text has gone from the page waits for nobody, and nobody could clear it.
    const current = await withCurrentSuggestions(deps, meta.id, threads);
    assertRoomForSuggestion({ threads: current, threadId: input.threadId ?? null, body, edits, now, limits });
    let thread: CommentThread;
    if (input.threadId === undefined) {
      const block = input.replace ? readBlock(html, input.replace.anchorId) : null;
      thread = CommentThread.open({
        id: deps.runtime.ids.threadId(), artifactId: meta.id, comment: proposal, now,
        anchor: { anchorId: input.replace?.anchorId ?? null, anchorText: block ? block.text.slice(0, 160) : null, version: input.baseVersion },
      });
    } else {
      const state = threads.find((t) => t.id === input.threadId);
      if (!state) throw notFound('No such comment thread', { id: input.threadId });
      thread = CommentThread.rehydrate(state);
      thread.reply({ ...proposal, now });
    }
    const comment = thread.state.comments.at(-1)!;
    const event: ArtifactEvent = {
      type: input.threadId === undefined ? 'comment.thread.created' : 'comment.created',
      id: meta.id, threadId: thread.id, by: input.principal.id,
      ...(comment.origin ? { via: 'agent' as const } : {}),
      kind: 'suggestion', suggestionId: suggestionOf(comment)!.id,
    };
    await commitMutation(deps.comments, deps.runtime.events, [event], (options) => deps.comments.putThread(thread.state, options));
    return { suggestion: summarise(deps, meta.id, thread.id, comment), thread: thread.state };
  });
}

/** The words of one block, for a person about to rewrite them. Needs the right to propose. */
export async function readSuggestionBlock(deps: Deps, input: { readonly artifactId: string; readonly principal: Caller; readonly version: number; readonly anchorId: string }): Promise<EditableBlock & { readonly version: number; readonly anchorId: string }> {
  const { meta, may } = await authorised(deps, input.artifactId, input.principal, 'suggestion_propose');
  if (!may.propose) throw forbidden('You cannot suggest edits to this artifact');
  if (!meta.versions.some((v) => v.version === input.version)) throw notFound('No such artifact version', { id: input.artifactId, version: input.version });
  const block = readBlock(await pageAt(deps, meta, input.version), input.anchorId);
  if (!block) throw notFound('That element is not in this version', { anchorId: input.anchorId });
  return { ...block, version: input.version, anchorId: input.anchorId };
}

/** The diff a person decides on, worked out against the current version from the stored edits. Anyone who can read the thread may see it. */
export async function previewSuggestion(deps: Deps, input: { readonly artifactId: string; readonly suggestionId: string; readonly principal: Caller }): Promise<SuggestionPreview> {
  const { meta } = await authorised(deps, input.artifactId, input.principal, 'suggestion_preview');
  const found = await find(deps, meta.id, input.suggestionId);
  const { suggestion } = found;
  const page = once(() => pageAt(deps, meta, meta.version));
  const status = await currentStatus(deps, meta, found, page);
  const about = { id: suggestion.id, threadId: found.thread.id, status, baseVersion: suggestion.baseVersion, currentVersion: meta.version };
  let failure: { problem?: string; failingEdit?: number } = {};
  // A suggestion somebody already settled does not apply, even if the page has since come back to a state it would fit.
  if (suggestion.status === 'pending' && status !== 'expired') {
    try {
      const hunks = applyAndCheck(deps, await page(), suggestion.edits);
      return { ...about, applies: true, ...(suggestion.baseVersion === meta.version ? {} : { rebasedFrom: suggestion.baseVersion }), hunks };
    } catch (error) {
      if (!(error instanceof DomainError) || error.code !== 'invalid') throw error;
      failure = { problem: error.message, ...(typeof error.detail.index === 'number' ? { failingEdit: error.detail.index } : {}) };
    }
  }
  return { ...about, applies: false, ...failure, hunks: applySuggestionEdits(await pageAt(deps, meta, suggestion.baseVersion), suggestion.edits).hunks };
}

/** What became of a suggestion, for whoever made it and whoever may decide it. */
export async function getSuggestion(deps: Deps, input: { readonly artifactId: string; readonly suggestionId: string; readonly principal: Caller; readonly tool?: string }): Promise<SuggestionSummary> {
  const { meta, may } = await authorised(deps, input.artifactId, input.principal, input.tool ?? 'suggestion_status');
  const found = await find(deps, meta.id, input.suggestionId);
  if (found.comment.authorId !== input.principal.id && !may.decide) throw notFound('No such suggestion', { id: input.suggestionId });
  return summarise(deps, meta.id, found.thread.id, found.comment, await currentStatus(deps, meta, found, () => pageAt(deps, meta, meta.version)));
}

/**
 * Record a decision on the thread as it is NOW, not as it was when the request arrived, so a reply posted meanwhile is
 * kept. `then` may add to the thread (the note, the resolve) before it is written once.
 */
async function settle(deps: Deps, meta: ArtifactMeta, suggestionId: string, decision: SuggestionDecision, events: readonly ArtifactEvent[], then?: (thread: CommentThread, now: Date) => void): Promise<SuggestionSummary> {
  const { thread: state, comment } = await find(deps, meta.id, suggestionId);
  const thread = CommentThread.rehydrate(state);
  const now = deps.runtime.now();
  thread.decide({ suggestionId, decision, now });
  then?.(thread, now);
  await commitMutation(deps.comments, deps.runtime.events, events, (options) => deps.comments.putThread(thread.state, options));
  return summarise(deps, meta.id, thread.id, thread.state.comments.find((c) => c.id === comment.id)!);
}

const already = (id: string, status: SuggestionStatus): DomainError => conflict(`This suggestion is already ${status}`, { id, status });

/** Refuse anything but a pending suggestion, and write down that it lapsed if that is what happened. */
async function requirePending(deps: Deps, meta: ArtifactMeta, found: Found): Promise<void> {
  const status = statusAt(found.comment, found.suggestion, deps.runtime.now(), limitsOf(deps));
  if (status === 'pending') return;
  if (status === 'expired' && found.suggestion.status === 'pending') await settle(deps, meta, found.suggestion.id, { status: 'expired' }, []);
  throw already(found.suggestion.id, status);
}

/**
 * Accept: the only way a suggestion becomes a version.
 *
 * `expectedVersion` is the version the reviewer's preview was worked out against. If the artifact has moved on, nothing
 * is applied and nothing is retried: the reviewer approved a particular change to a particular page. The version is
 * credited to the proposer and the event names the acceptor.
 *
 * The version is written before the thread, because the version has the guard. If the second write fails the version
 * stands and the suggestion still reads as pending; the next look finds its edits no longer match and calls it stale.
 */
export async function acceptSuggestion(deps: Deps, input: { readonly artifactId: string; readonly suggestionId: string; readonly principal: Caller; readonly expectedVersion: number }): Promise<{ meta: ArtifactMeta; suggestion: SuggestionSummary }> {
  const { principal } = input;
  // Checked here as well as at the REST door, so a host that calls this from its own route cannot publish while paused.
  await assertWritesOpen(deps, 'update', principal.id);
  const { meta, may } = await authorised(deps, input.artifactId, principal, 'suggestion_accept');
  if (!may.decide) throw forbidden('Only somebody who can edit this artifact may accept a suggestion');
  return exclusively(deps, meta.id, async () => {
    const found = await find(deps, meta.id, input.suggestionId);
    const { suggestion, comment } = found;
    if (comment.authorId === null || comment.authorId === principal.id) throw forbidden('Somebody else has to accept a suggestion you made');
    if (!Number.isSafeInteger(input.expectedVersion)) throw invalid('expectedVersion is required: the currentVersion of the preview you looked at');
    await requirePending(deps, meta, found);

    const latest = await deps.store.get(meta.id);
    if (!latest) throw notFound('No such artifact', { id: meta.id });
    if (latest.version !== input.expectedVersion) {
      throw conflict('The artifact changed since you looked at this suggestion. Nothing was applied; look at it again', {
        id: meta.id, suggestionId: suggestion.id, expectedVersion: input.expectedVersion, currentVersion: latest.version,
      });
    }
    try {
      applySuggestionEdits(await pageAt(deps, latest, latest.version), suggestion.edits);
    } catch (error) {
      if (!(error instanceof DomainError) || error.code !== 'invalid') throw error;
      await settle(deps, meta, suggestion.id, { status: 'stale' }, [
        { type: 'comment.suggestion.stale', id: meta.id, threadId: found.thread.id, suggestionId: suggestion.id, version: latest.version, by: 'system' },
      ]);
      throw conflict(`This suggestion no longer fits the page: ${error.message}`, { suggestionId: suggestion.id, status: 'stale', currentVersion: latest.version, ...error.detail });
    }

    const updated = await updateArtifact(deps, {
      id: meta.id,
      by: comment.authorId,
      authorised: true, // `may.decide` above is the check; the proposer is only named as the author.
      expectedVersion: input.expectedVersion,
      edits: suggestion.edits,
      suggestion: {
        id: suggestion.id, acceptedBy: principal.id, autoAccepted: false,
        assertPending: async () => {
          const { suggestion: now } = await find(deps, meta.id, suggestion.id);
          if (now.status !== 'pending') throw already(now.id, now.status);
        },
      },
    });
    const summary = await settle(deps, meta, suggestion.id, { status: 'accepted', by: principal.id, resultVersion: updated.version }, [
      { type: 'comment.suggestion.accepted', id: meta.id, threadId: found.thread.id, suggestionId: suggestion.id, version: updated.version, by: principal.id },
      ...(found.thread.status === 'open' ? [{ type: 'comment.thread.resolved' as const, id: meta.id, threadId: found.thread.id, by: principal.id, via: 'suggestion' as const }] : []),
    ], (thread, now) => {
      if (thread.status === 'resolved') return;
      thread.reply({ authorId: null, authorName: 'System', body: `Applied in v${updated.version}`, now });
      thread.resolve({ now });
    });
    return { meta: updated, suggestion: summary };
  });
}

/** Make sure the decision that was just written is the one that stuck: another process may have settled it first. */
async function confirm(deps: Deps, meta: ArtifactMeta, summary: SuggestionSummary): Promise<SuggestionSummary> {
  const { suggestion } = await find(deps, meta.id, summary.id);
  if (suggestion.status !== summary.status) throw already(summary.id, suggestion.status);
  return summary;
}

/** Reject, with an optional reason. The thread stays open so the conversation can go on. */
export async function rejectSuggestion(deps: Deps, input: { readonly artifactId: string; readonly suggestionId: string; readonly principal: Caller; readonly reason?: unknown }): Promise<SuggestionSummary> {
  const { meta, may } = await authorised(deps, input.artifactId, input.principal, 'suggestion_reject');
  if (!may.decide) throw forbidden('Only somebody who can edit this artifact may reject a suggestion');
  const reason = validateRejectReason(input.reason);
  return exclusively(deps, meta.id, async () => {
    const found = await find(deps, meta.id, input.suggestionId);
    await requirePending(deps, meta, found);
    return confirm(deps, meta, await settle(deps, meta, input.suggestionId, { status: 'rejected', by: input.principal.id, reason }, [
      { type: 'comment.suggestion.rejected', id: meta.id, threadId: found.thread.id, suggestionId: input.suggestionId, by: input.principal.id },
    ]));
  });
}

/** Take back your own suggestion. Nobody else can, including the owner, who rejects it instead. */
export async function withdrawSuggestion(deps: Deps, input: { readonly artifactId: string; readonly suggestionId: string; readonly principal: Caller }): Promise<SuggestionSummary> {
  const { meta } = await authorised(deps, input.artifactId, input.principal, 'suggestion_withdraw');
  return exclusively(deps, meta.id, async () => {
    const found = await find(deps, meta.id, input.suggestionId);
    if (found.comment.authorId !== input.principal.id) throw forbidden('Only the person who made a suggestion can withdraw it');
    await requirePending(deps, meta, found);
    return confirm(deps, meta, await settle(deps, meta, input.suggestionId, { status: 'withdrawn', by: input.principal.id }, []));
  });
}
