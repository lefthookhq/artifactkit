/**
 * An in-memory `PrincipalDirectory`: the reference adapter, and enough for tests, demos and small
 * self-hosted deployments that keep a handful of people in config.
 *
 * Sessions resolve by bearer token (`Authorization: Bearer <token>`) or an `ak_session=<token>`
 * cookie. A share-link visitor with no token is anonymous (null), which is exactly what the kit
 * expects: they may view, never write.
 */

import type { DirectoryEntry, Principal, UserScope, ViewerSession } from '../../domain/principal.ts';
import type { PrincipalDirectory } from '../../ports/index.ts';

export interface DirectoryPerson {
  readonly id: string;
  readonly name?: string;
  readonly email?: string;
  readonly avatarUrl?: string;
  readonly guest?: boolean;
}

export function createMemoryDirectory(options: { people: readonly DirectoryPerson[]; tokens?: Readonly<Record<string, string>> }): PrincipalDirectory {
  const byId = new Map(options.people.map((p) => [p.id, p]));
  const tokens = options.tokens ?? {};

  const entry = (p: DirectoryPerson): DirectoryEntry => ({
    id: p.id,
    guest: p.guest === true,
    ...(p.name === undefined ? {} : { name: p.name }),
    ...(p.email === undefined ? {} : { email: p.email }),
    ...(p.avatarUrl === undefined ? {} : { avatarUrl: p.avatarUrl }),
  });

  const tokenOf = (session: ViewerSession): string | null =>
    /^Bearer\s+(.+)$/i.exec(session.authorization?.trim() ?? '')?.[1] ?? /(?:^|;\s*)ak_session=([^;]+)/.exec(session.cookie ?? '')?.[1] ?? null;

  return {
    async resolve(session): Promise<Principal | null> {
      const token = tokenOf(session);
      const id = token === null ? undefined : tokens[token];
      const person = id === undefined ? undefined : byId.get(id);
      if (!person) return null;
      return { id: person.id, guest: person.guest === true, ...(person.email === undefined ? {} : { email: person.email }) };
    },
    async profiles(ids) {
      return ids.flatMap((id) => {
        const person = byId.get(id);
        return person ? [entry(person)] : [];
      });
    },
    async search(query, scopes: readonly UserScope[], limit) {
      const q = query.trim().toLowerCase();
      const matches = [...byId.values()].filter(
        (p) => q !== '' && ((p.name ?? '').toLowerCase().includes(q) || (scopes.includes('email') && (p.email ?? '').toLowerCase().includes(q))),
      );
      return matches.slice(0, limit).map(entry);
    },
  };
}
