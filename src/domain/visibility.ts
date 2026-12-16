/**
 * Pure rules for team visibility (ADR 0011). No I/O: the stores that hold every artifact in memory (memory, fs,
 * KV) share `visibleTo`, and the SQL adapters say the same thing in their query, so "who is on the team's list"
 * has one definition.
 */

import type { ArtifactMeta } from './artifact/artifact.ts';

/**
 * Does this artifact's organisation admit a caller of `org`? An artifact with no recorded organisation admits any
 * org (the host decides who may enter by its own `isTeamMember`); one with an organisation admits only that
 * organisation, so a team never crosses organisations in a list, a search or a count.
 */
export const orgAdmits = (meta: Pick<ArtifactMeta, 'ownerOrg'>, org: string | undefined): boolean =>
  meta.ownerOrg === undefined || meta.ownerOrg === org;

/** The owner's own artifacts plus every `team` artifact of the caller's organisation. */
export const isVisibleTo = (meta: ArtifactMeta, owner: string, org: string | undefined): boolean =>
  meta.owner === owner || (meta.visibility === 'team' && orgAdmits(meta, org));

/** `listVisible` over metadata already in hand: filter, newest change first, bound, and count what matched. */
export function selectVisible(
  metas: readonly ArtifactMeta[],
  options: { readonly owner: string; readonly org?: string | undefined; readonly limit: number },
): { readonly items: ArtifactMeta[]; readonly total: number } {
  const matched = metas
    .filter((meta) => isVisibleTo(meta, options.owner, options.org))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { items: matched.slice(0, Math.max(options.limit, 0)), total: matched.length };
}
