/**
 * Artifact state in memory — the reference implementation.
 *
 * One map, keyed by `${artifactId}\u0000${scope}\u0000${key}`: the NUL separator means a scope or key
 * containing the others' delimiters cannot collide, which a `:` or `/` join would allow.
 */

import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { StateEntry, StateSummary } from '../../domain/state/state.ts';
import type { StateStore } from '../../ports/index.ts';

const join = (artifactId: string, scope: string, key: string) => `${artifactId}\u0000${scope}\u0000${key}`;

export interface MemoryStateStore extends StateStore {
  /** Everything, for assertions. */
  readonly inspect: ReadonlyMap<string, StateEntry>;
}

export function createMemoryStateStore(): MemoryStateStore {
  const entries = new Map<string, StateEntry>();

  return {
    inspect: entries,

    async get(artifactId: ArtifactId, scope, key) {
      return entries.get(join(artifactId, scope, key)) ?? null;
    },

    async put(entry) {
      entries.set(join(entry.artifactId, entry.scope, entry.key), entry);
    },

    async putIfRev(entry, expectRev) {
      const current = entries.get(join(entry.artifactId, entry.scope, entry.key)) ?? null;
      const seen = current?.rev ?? null;
      if (seen !== expectRev) return false;
      entries.set(join(entry.artifactId, entry.scope, entry.key), entry);
      return true;
    },

    async remove(artifactId, scope, key) {
      return entries.delete(join(artifactId, scope, key));
    },

    async list(artifactId: ArtifactId, scope, prefix): Promise<StateSummary[]> {
      const out: StateSummary[] = [];
      for (const entry of entries.values()) {
        if (entry.artifactId !== artifactId || entry.scope !== scope) continue;
        if (prefix !== '' && !entry.key.startsWith(prefix)) continue;
        out.push({ key: entry.key, rev: entry.rev, bytes: entry.bytes, updatedAt: entry.updatedAt });
      }
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },

    async usage(artifactId: ArtifactId) {
      let total = 0;
      for (const entry of entries.values()) if (entry.artifactId === artifactId) total += entry.bytes;
      return total;
    },
  };
}
