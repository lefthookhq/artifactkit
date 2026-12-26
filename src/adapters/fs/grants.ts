/**
 * Grants on the filesystem: `<root>/grants/<artifactId>.json`, one array per artifact, replaced
 * atomically. Read-modify-write is safe for one process and not across two, the same restriction the
 * artifact store declares; a deployment with several writers uses a database adapter.
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertGrant, subjectKey, type Grant } from '../../domain/grant/grant.ts';
import type { GrantStore } from '../../ports/index.ts';

export function createFsGrantStore(root: string): GrantStore {
  const path = (artifactId: string) => join(root, 'grants', `${encodeURIComponent(artifactId)}.json`);
  const read = async (artifactId: string): Promise<Grant[]> => {
    try {
      return JSON.parse(await readFile(path(artifactId), 'utf8')) as Grant[];
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return [];
      throw error;
    }
  };
  const write = async (artifactId: string, grants: Grant[]): Promise<void> => {
    const target = path(artifactId);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(grants), 'utf8');
    await rename(tmp, target);
  };
  return {
    capabilities: { consistentListings: true },
    async put(grant) {
      assertGrant(grant);
      const key = subjectKey(grant.subject);
      const kept = (await read(grant.artifactId)).filter((g) => subjectKey(g.subject) !== key);
      await write(grant.artifactId, [...kept, grant]);
    },
    async remove(artifactId, subject) {
      const key = subjectKey(subject);
      const all = await read(artifactId);
      const kept = all.filter((g) => subjectKey(g.subject) !== key);
      if (kept.length === all.length) return false;
      await write(artifactId, kept);
      return true;
    },
    async list(artifactId) {
      return (await read(artifactId)).sort((a, b) => subjectKey(a.subject).localeCompare(subjectKey(b.subject)));
    },
    async removePerson(email) {
      const subject = subjectKey({ kind: 'email', email });
      const names = await readdir(join(root, 'grants')).catch((error) => {
        if ((error as { code?: string }).code === 'ENOENT') return [] as string[];
        throw error;
      });
      let n = 0;
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const artifactId = decodeURIComponent(name.slice(0, -'.json'.length));
        const all = await read(artifactId);
        const kept = all.filter((g) => subjectKey(g.subject) !== subject);
        if (kept.length === all.length) continue;
        await write(artifactId, kept);
        n += all.length - kept.length;
      }
      return n;
    },
    async removeArtifact(artifactId) {
      const n = (await read(artifactId)).length;
      await rm(path(artifactId), { force: true });
      return n;
    },
  };
}
