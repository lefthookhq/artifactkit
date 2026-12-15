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
      // No await between the read and the set, so the rev bump cannot interleave with another writer.
      const id = join(entry.artifactId, entry.scope, entry.key);
      const committed: StateEntry = { ...entry, rev: (entries.get(id)?.rev ?? 0) + 1 };
      entries.set(id, committed);
      return committed;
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

    async removeArtifact(artifactId: ArtifactId) {
      let removed = 0;
      for (const [id, entry] of [...entries]) {
        if (entry.artifactId !== artifactId) continue;
        entries.delete(id);
        removed++;
      }
      return removed;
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
