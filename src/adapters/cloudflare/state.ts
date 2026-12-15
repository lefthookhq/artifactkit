/**
 * Artifact state in Cloudflare KV — the small-deployments adapter.
 *
 * KV has no compare-and-set and no cheap "sum the bytes of an artifact", so this adapter is honest
 * about the two things it cannot promise:
 *   - `putIfRev` throws `unsupported`: a page that needs it must run against Postgres (or accept
 *     last-write-wins, which is what `window.storage` does anyway).
 *   - `usage()` walks the artifact's keys and sums their stored JSON. That is O(keys) reads, fine for
 *     a few hundred keys and the reason `maxKeysPerScope` is enforced in the domain.
 */

import { unsupported } from '../../domain/errors.ts';
import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { StateEntry, StateSummary } from '../../domain/state/state.ts';
import type { StateStore } from '../../ports/index.ts';

export interface StateKvLike {
  get(key: string, options?: { type?: 'text' }): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{
    keys: { name: string }[];
    list_complete?: boolean;
    cursor?: string;
  }>;
}

const prefixFor = (artifactId: string, scope: string) => `state/${artifactId}/${encodeURIComponent(scope)}/`;

export function createKvStateStore(kv: StateKvLike): StateStore {
  const read = async (key: string): Promise<StateEntry | null> => {
    const raw = await kv.get(key, { type: 'text' });
    if (raw === null) return null;
    return JSON.parse(raw) as StateEntry;
  };

  const allKeys = async (artifactId: ArtifactId, scope: string): Promise<string[]> => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await kv.list({ prefix: prefixFor(artifactId, scope), ...(cursor ? { cursor } : {}) });
      names.push(...page.keys.map((k) => k.name));
      cursor = page.list_complete === false ? page.cursor : undefined;
    } while (cursor);
    return names;
  };

  return {
    async get(artifactId, scope, key) {
      return read(`${prefixFor(artifactId, scope)}${key}`);
    },

    async put(entry) {
      // KV cannot make the read and the write atomic, which is the same reason it cannot compare and
      // set: two racing writers can be handed the same rev, and the store declares that rather than hiding it.
      const full = `${prefixFor(entry.artifactId, entry.scope)}${entry.key}`;
      const committed: StateEntry = { ...entry, rev: ((await read(full))?.rev ?? 0) + 1 };
      await kv.put(full, JSON.stringify(committed));
      return committed;
    },

    async putIfRev(entry) {
      // KV is last-write-wins by construction: claiming otherwise would be a silent lie, and the
      // caller cannot tell a lost race from a won one.
      void entry;
      throw unsupported('This store cannot compare and set; use the Postgres adapter for optimistic concurrency');
    },

    async remove(artifactId, scope, key) {
      const full = `${prefixFor(artifactId, scope)}${key}`;
      const existing = await read(full);
      if (existing === null) return false;
      await kv.delete(full);
      return true;
    },

    async removeArtifact(artifactId: ArtifactId) {
      let removed = 0;
      let cursor: string | undefined;
      do {
        const page = await kv.list({ prefix: `state/${artifactId}/`, ...(cursor ? { cursor } : {}) });
        for (const { name } of page.keys) {
          await kv.delete(name);
          removed++;
        }
        cursor = page.list_complete === false ? page.cursor : undefined;
      } while (cursor);
      return removed;
    },

    async list(artifactId: ArtifactId, scope, prefix): Promise<StateSummary[]> {
      const names = await allKeys(artifactId, scope);
      const out: StateSummary[] = [];
      for (const name of names) {
        const key = name.slice(prefixFor(artifactId, scope).length);
        if (prefix !== '' && !key.startsWith(prefix)) continue;
        const entry = await read(name);
        if (entry) out.push({ key: entry.key, rev: entry.rev, bytes: entry.bytes, updatedAt: entry.updatedAt });
      }
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },

    async usage(artifactId: ArtifactId) {
      let total = 0;
      // Both scopes: personal keys are namespaced by principal, which this adapter does not enumerate
      // cheaply, so it asks KV for everything under the artifact instead.
      const page = await kv.list({ prefix: `state/${artifactId}/` });
      for (const { name } of page.keys) {
        const entry = await read(name);
        if (entry) total += entry.bytes;
      }
      return total;
    },
  };
}
