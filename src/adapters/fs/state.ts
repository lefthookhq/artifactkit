/**
 * Artifact state on the filesystem. Same directories as everything else, one JSON file per key:
 *
 *   <root>/state/<artifactId>/<scope>/<key>.json
 *
 * Compare-and-set is a read-compare-rename, which is safe for one process and **not** safe across two
 * — the artifact store has the same restriction and declares it, and a deployment that needs real CAS
 * uses Postgres.
 */

import { mkdir, readdir, readFile, rm, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { StateEntry, StateSummary } from '../../domain/state/state.ts';
import type { StateStore } from '../../ports/index.ts';

const writeAtomic = async (path: string, data: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data, 'utf8');
  await rename(tmp, path);
};

const readEntry = async (path: string): Promise<StateEntry | null> => {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as StateEntry;
  } catch {
    return null;
  }
};

export function createFsStateStore(root: string): StateStore {
  // Read-modify-write per key is serialised within this process, so two concurrent writers cannot both
  // read rev N and both commit N + 1. Across processes it is still a race, as the header says.
  const tails = new Map<string, Promise<unknown>>();
  const serial = <T>(path: string, task: () => Promise<T>): Promise<T> => {
    const run = (tails.get(path) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => undefined);
    tails.set(path, tail);
    void tail.then(() => {
      if (tails.get(path) === tail) tails.delete(path);
    });
    return run;
  };

  const scopedDir = (artifactId: string, scope: string) =>
    join(root, 'state', artifactId, encodeURIComponent(scope));

  const pathFor = (artifactId: string, scope: string, key: string) =>
    join(scopedDir(artifactId, scope), `${encodeURIComponent(key)}.json`);

  return {
    async get(artifactId: ArtifactId, scope, key) {
      return readEntry(pathFor(artifactId, scope, key));
    },

    put(entry) {
      const path = pathFor(entry.artifactId, entry.scope, entry.key);
      return serial(path, async () => {
        const committed: StateEntry = { ...entry, rev: ((await readEntry(path))?.rev ?? 0) + 1 };
        await writeAtomic(path, JSON.stringify(committed));
        return committed;
      });
    },

    putIfRev(entry, expectRev) {
      const path = pathFor(entry.artifactId, entry.scope, entry.key);
      return serial(path, async () => {
        const current = await readEntry(path);
        if ((current?.rev ?? null) !== expectRev) return false;
        await writeAtomic(path, JSON.stringify(entry));
        return true;
      });
    },

    async remove(artifactId, scope, key) {
      const path = pathFor(artifactId, scope, key);
      if ((await readEntry(path)) === null) return false;
      await rm(path);
      return true;
    },

    async removeArtifact(artifactId: ArtifactId) {
      // `state/<artifactId>/<scope>/<key>.json`: every scope of the artifact is one directory tree.
      const base = join(root, 'state', artifactId);
      let removed = 0;
      for (const scope of await readdir(base).catch(() => [] as string[])) {
        removed += (await readdir(join(base, scope)).catch(() => [] as string[])).filter((n) => n.endsWith('.json')).length;
      }
      await rm(base, { recursive: true, force: true });
      return removed;
    },

    async list(artifactId: ArtifactId, scope, prefix): Promise<StateSummary[]> {
      let names: string[];
      try {
        names = await readdir(scopedDir(artifactId, scope));
      } catch {
        return [];
      }
      const out: StateSummary[] = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const key = decodeURIComponent(name.slice(0, -'.json'.length));
        if (prefix !== '' && !key.startsWith(prefix)) continue;
        const entry = await readEntry(join(scopedDir(artifactId, scope), name));
        if (entry) out.push({ key: entry.key, rev: entry.rev, bytes: entry.bytes, updatedAt: entry.updatedAt });
      }
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },

    async usage(artifactId: ArtifactId) {
      const base = join(root, 'state', artifactId);
      let scopes: string[];
      try {
        scopes = await readdir(base);
      } catch {
        return 0;
      }
      let total = 0;
      for (const scope of scopes) {
        let names: string[] = [];
        try {
          names = await readdir(join(base, scope));
        } catch {
          continue;
        }
        for (const name of names) {
          const entry = await readEntry(join(base, scope, name));
          if (entry) total += entry.bytes;
        }
      }
      return total;
    },
  };
}
