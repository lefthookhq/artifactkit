/**
 * Which declared capabilities keep an artifact internal.
 *
 * A page that declares `assets`, `files`, `mcp` or `sample` reaches things a stranger must never
 * reach through that page: uploaded files, a registered file source, a tool server, a model, all
 * through credentials the host holds. Claude's contract says such an artifact is organisation-internal
 * and cannot be shared publicly; here that is a rule of the aggregate, enforced both ways (declaring on
 * a shared artifact, sharing a declaring one) so the order of the two gestures cannot be used to get
 * around it.
 *
 * The list lives on the registry (`neverPublic` on a descriptor), so a new capability opts in at the
 * place it is defined. `db` is NOT on it: it has always degraded to `null` for an anonymous
 * share-link visitor. `room` and `dictation` are not either: neither acts with host credentials, and
 * `dictation` is already withheld from guests (`requiresMember`).
 */

import { neverPublicNames, publicShareBlockedBy } from './registry.ts';

export const NEVER_PUBLIC: readonly string[] = neverPublicNames();

/** The declared names that forbid a public share link, in declaration order. */
export const privateCapabilities = publicShareBlockedBy;
