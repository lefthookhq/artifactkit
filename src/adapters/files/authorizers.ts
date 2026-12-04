/**
 * Reference `FileAuthorizer`s and the in-memory registry. A deployment with a real notion of
 * "member of project X" writes its own authorizer (that is the point of the port); these cover the
 * common shapes and, importantly, fail CLOSED: an anonymous visitor is never allowed, and there is no
 * "allow everyone" helper to reach for by mistake.
 */

import { atLeast, type Level } from '../../domain/level/level.ts';
import type { FileAuthorizer, FileSource, FileSourceRegistry, RegisteredFileSource } from '../../ports/index.ts';

/** Allow identified viewers whose level on the declaring artifact is at least `minimum`. */
export function levelAuthorizer(minimum: Level = 'view'): FileAuthorizer {
  return {
    async canRead({ principal, level }) {
      return principal !== null && level !== null && atLeast(level, minimum);
    },
  };
}

/** Allow exactly these principal ids (the publisher check passes the publisher's id too). */
export function principalAuthorizer(ids: readonly string[]): FileAuthorizer {
  const allowed = new Set(ids);
  return {
    async canRead({ principal }) {
      return principal !== null && allowed.has(principal.id);
    },
  };
}

export interface FileSourceEntry {
  readonly source: FileSource;
  readonly authorizer: FileAuthorizer;
}

/** A registry from a plain object. Names follow the same grammar the registry validates on declare. */
export function createFileSourceRegistry(sources: Readonly<Record<string, FileSourceEntry>>): FileSourceRegistry {
  const table = new Map<string, RegisteredFileSource>();
  for (const [name, entry] of Object.entries(sources)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error(`"${name}" is not a valid file source name`);
    table.set(name, { source: entry.source, authorizer: entry.authorizer });
  }
  return {
    names: () => [...table.keys()],
    get: (name) => table.get(name),
  };
}
