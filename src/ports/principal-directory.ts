/**
 * Identity, kept outside the kit (ADR 0005). A deployment supplies how a session becomes a person,
 * how ids become profiles and how people are searched; the kit never learns passwords, sessions or
 * where names live.
 *
 * `profiles` and `search` return what the directory knows. The `user` capability then applies the
 * scopes the page declared, so a page that declared no `profile` scope never sees a name even from
 * a directory that would have handed one over.
 */

import type { DirectoryEntry, Principal, UserScope, ViewerSession } from '../domain/principal.ts';

export interface PrincipalDirectory {
  /** The person behind this session, or null for an anonymous visitor. Never throws for "no one". */
  resolve(session: ViewerSession): Promise<Principal | null>;
  /** One entry per id the directory can resolve; unknown ids are simply absent. */
  profiles(ids: readonly string[]): Promise<DirectoryEntry[]>;
  /** A typeahead: best match first, at most `limit`. `scopes` says which fields the caller may use. */
  search(query: string, scopes: readonly UserScope[], limit: number): Promise<DirectoryEntry[]>;
}
