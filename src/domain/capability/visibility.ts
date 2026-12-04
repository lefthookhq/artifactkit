/**
 * Which declared capabilities keep an artifact internal.
 *
 * A page that declares `assets`, `files`, `mcp` or `sample` reaches things a stranger must never
 * reach through that page: uploaded files, a registered file source, a tool server, a model. Claude's
 * contract says such an artifact is organisation-internal and cannot be shared publicly; here that is
 * a rule of the aggregate, enforced both ways (declaring on a shared artifact, sharing a declaring
 * one) so the order of the two gestures cannot be used to get around it.
 *
 * `db` is NOT on the list: it has always degraded to `null` for an anonymous share-link visitor.
 */

import type { DeclaredCapabilities } from './registry.ts';

export const NEVER_PUBLIC: readonly string[] = ['assets', 'files', 'mcp', 'sample'];

/** The declared names that forbid a public share link, in declaration order. */
export const privateCapabilities = (declared: DeclaredCapabilities | undefined): string[] =>
  Object.keys(declared ?? {}).filter((name) => NEVER_PUBLIC.includes(name));
