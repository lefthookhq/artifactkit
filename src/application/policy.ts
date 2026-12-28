/**
 * The artifact policy (ADR 0011 section 2): the one place where "who, beyond the owner, may see and comment on
 * this artifact" is decided for the MCP tools. A host that configures nothing gets `ownerOnlyPolicy`'s answers by
 * construction, because without `Deps.policy` none of this runs and every use case keeps the owner rule it always
 * had.
 *
 * What the kit asks, and what it does not. It asks `read` and `comment` about an existing artifact whose owner is
 * someone else. It never asks about the owner (the owner of an artifact can always read and comment on it, so a
 * policy cannot lock an owner out), and it does not ask `write` or `manage` at all yet: writing, restoring,
 * sharing, unsharing, deleting and changing visibility stay owner-only in the aggregate. Those two actions are in
 * the vocabulary so `ToolSuccessContext.allowed` and a later release can speak about them; today a policy that
 * answers `true` for them changes nothing, with one exception: where `Deps.suggestions` is set, `write` is asked to
 * decide who beyond the owner may accept or reject a suggestion.
 */

import { asArtifactId, type ArtifactMeta, type Visibility } from '../domain/artifact/artifact.ts';
import { orgAdmits } from '../domain/visibility.ts';
import { unsupported } from '../domain/errors.ts';
import type { ArtifactStore } from '../ports/index.ts';

/**
 * `suggest` (propose an edit for somebody else to accept) is asked only on a deployment with `Deps.suggestions`. It is
 * its own question rather than part of `comment`, so a policy written before suggestions existed does not start
 * answering it by accident: a policy that names the actions it allows refuses this one until it is told otherwise.
 */
export type ArtifactAction = 'read' | 'comment' | 'suggest' | 'write' | 'manage';

/** Every action, for a caller that owns the artifact. An owner edits rather than suggests, so `suggest` is not listed. */
export const ALL_ACTIONS: readonly ArtifactAction[] = Object.freeze(['read', 'comment', 'write', 'manage']);

/** The caller as a policy sees them. The MCP layer's `Principal` is this shape. */
export interface PolicyPrincipal {
  readonly id: string;
  readonly label?: string;
  /** The caller's organisation, when the host has one. */
  readonly org?: string;
}

/** What `artifact_list` and `artifact_search` enumerate. */
export type ListScope =
  | { readonly kind: 'owner'; readonly owner: string }
  /** The caller's own artifacts plus every `team` artifact of `org`. Needs `ArtifactStore.listVisible`. */
  | { readonly kind: 'visible'; readonly owner: string; readonly org?: string };

export interface ArtifactPolicy {
  /**
   * May this principal do this to this existing artifact? Asked only for an artifact someone else owns. `tool` is
   * the MCP tool being served, for audit and for a host that needs it. Anything other than exactly `true` is a
   * refusal, and a throw fails the call: a policy that cannot answer never opens the door.
   */
  authorize(input: {
    readonly principal: PolicyPrincipal;
    readonly action: ArtifactAction;
    readonly meta: ArtifactMeta;
    readonly tool: string;
  }): boolean | Promise<boolean>;
  /**
   * What `artifact_list` and `artifact_search` enumerate. Absent means `{ kind: 'owner' }`, today's behaviour.
   * `mine` is the caller asking for their own artifacts only (the `artifact_list` argument of that name).
   */
  scope?(input: { readonly principal: PolicyPrincipal; readonly mine?: boolean }): ListScope | Promise<ListScope>;
}

/** The default, written out: the owner and nobody else. Configuring it is the same as configuring nothing. */
export const ownerOnlyPolicy: ArtifactPolicy = Object.freeze<ArtifactPolicy>({
  authorize: ({ principal, meta }) => meta.owner === principal.id,
  scope: ({ principal }) => ({ kind: 'owner', owner: principal.id }),
});

/**
 * A policy that reads each artifact's `visibility` (ADR 0011). `private`: the owner alone, for every action.
 * `team`: `read`, `comment` and `suggest` for whoever `isTeamMember` admits, and only within the artifact's own
 * organisation when it records one (`ownerOrg`), while `write` and `manage` stay with the owner. Listing is the
 * caller's own artifacts plus every `team` artifact of the caller's organisation: never "everything".
 *
 * `isTeamMember` is the host's: it receives the artifact so it can apply its own boundary (for example "any
 * principal my auth layer admitted", or a lookup in its own directory).
 */
export function visibilityPolicy(options: {
  readonly isTeamMember: (principal: PolicyPrincipal, meta: ArtifactMeta) => boolean | Promise<boolean>;
}): ArtifactPolicy {
  if (typeof options?.isTeamMember !== 'function') throw new Error('visibilityPolicy needs an isTeamMember function');
  return {
    async authorize({ principal, action, meta }) {
      if (meta.owner === principal.id) return true;
      if (meta.visibility !== 'team') return false;
      if (action !== 'read' && action !== 'comment' && action !== 'suggest') return false;
      if (!orgAdmits(meta, principal.org)) return false;
      return (await options.isTeamMember(principal, meta)) === true;
    },
    scope({ principal, mine }) {
      return mine === true
        ? { kind: 'owner', owner: principal.id }
        : { kind: 'visible', owner: principal.id, ...(principal.org === undefined ? {} : { org: principal.org }) };
    },
  };
}

/** True for the owner, and for a non-owner the host's policy admits. A missing policy admits only the owner. */
export async function mayAccess(
  deps: { readonly policy?: ArtifactPolicy | undefined },
  input: { readonly principal: PolicyPrincipal; readonly action: ArtifactAction; readonly meta: ArtifactMeta; readonly tool: string },
): Promise<boolean> {
  if (input.meta.owner === input.principal.id) return true;
  if (!deps.policy) return false;
  return (await deps.policy.authorize(input)) === true;
}

/**
 * For a use case that still has the owner rule inside it: did the policy admit a non-owner? `true` is what the
 * caller passes on as `authorised`. Unknown ids, other people's missing artifacts and the owner's own all answer
 * `false`, so the use case reports them exactly as it did before there was a policy.
 */
export async function admittedByPolicy(
  deps: { readonly policy?: ArtifactPolicy | undefined; readonly store: Pick<ArtifactStore, 'get'> },
  input: { readonly id: string; readonly principal: PolicyPrincipal; readonly action: ArtifactAction; readonly tool: string },
): Promise<boolean> {
  if (!deps.policy) return false;
  let meta: ArtifactMeta | null;
  try {
    meta = await deps.store.get(asArtifactId(input.id));
  } catch {
    return false;
  }
  if (meta === null || meta.owner === input.principal.id) return false;
  return mayAccess(deps, { principal: input.principal, action: input.action, meta, tool: input.tool });
}

/** The scope a list or search should use for this caller; `owner` when the host has no policy or no `scope`. */
export async function scopeFor(
  deps: { readonly policy?: ArtifactPolicy | undefined; readonly store: Pick<ArtifactStore, 'listVisible'> },
  principal: PolicyPrincipal,
  mine: boolean,
): Promise<ListScope> {
  const owner: ListScope = { kind: 'owner', owner: principal.id };
  const asked = await deps.policy?.scope?.({ principal, ...(mine ? { mine: true } : {}) });
  if (asked === undefined) return owner;
  if (asked.kind === 'owner') return owner;
  if (asked.kind !== 'visible') throw unsupported('The policy returned a scope this kit does not know');
  if (!deps.store.listVisible) {
    throw unsupported('This store cannot list artifacts beyond the owner’s: create it with keepsVisibility (and run its schema), or use a policy with no visible scope');
  }
  // The owner half of the list is always the caller's own, whatever the policy named.
  return { kind: 'visible', owner: principal.id, ...(asked.org === undefined ? {} : { org: asked.org }) };
}

/**
 * How many matching artifacts a policy-filtered list or search examines before it filters, pages and counts. The
 * store matches on visibility and organisation; the policy has the last word on each artifact, and it must say it
 * across the candidates, not only across the page, or a refusal would change the total and crowd readable artifacts
 * out of the page. Beyond this many matches the rest is counted as the store counted it.
 */
export const POLICY_CANDIDATE_WINDOW = 500;

/** What the default `visibility` of a new artifact is: a value, or a function of the publisher evaluated at each publish. */
export type DefaultVisibility = Visibility | ((input: { readonly principal: PolicyPrincipal }) => Visibility | Promise<Visibility>);
