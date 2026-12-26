/**
 * Leads on the filesystem: one JSON array per artifact at `<root>/leads/<artifactId>.json`.
 *
 * `record` is read-modify-write with an atomic rename, so it is single-process safe — the same
 * restriction the artifact store has and declares. Two instances writing the same artifact's list at
 * once can lose one lead; a deployment that cares uses a store with a real unique index (Postgres),
 * which is why `dedupesEmail` is a declared capability rather than an assumption.
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { Lead, LeadStore } from '../../ports/index.ts';

const writeAtomic = async (path: string, data: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data, 'utf8');
  await rename(tmp, path);
};

const readLeads = async (path: string): Promise<Lead[]> => {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as Lead[]) : [];
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return [];
    throw error;
  }
};

const key = (email: string) => email.trim().toLowerCase();

export function createFsLeadStore(root: string): LeadStore {
  const dir = join(root, 'leads');
  const pathFor = (artifactId: string) => join(dir, `${artifactId}.json`);

  return {
    capabilities: { dedupesEmail: true, consistentListings: true },

    async record(lead: Lead) {
      const path = pathFor(lead.artifactId);
      const leads = await readLeads(path);
      const entry = key(lead.email);
      if (leads.some((existing) => key(existing.email) === entry)) return false;
      await writeAtomic(path, JSON.stringify([...leads, lead]));
      return true;
    },

    async list(artifactId: ArtifactId) {
      return (await readLeads(pathFor(artifactId))).sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
    },

    async removeArtifact(artifactId: ArtifactId) {
      const path = pathFor(artifactId);
      const count = (await readLeads(path)).length;
      await rm(path, { force: true });
      return count;
    },

    async removePerson(email: string) {
      // Only a missing directory means "no leads": any other failure must not read as "erased".
      const names = await readdir(dir).catch((error) => {
        if ((error as { code?: string }).code === 'ENOENT') return [] as string[];
        throw error;
      });
      let removed = 0;
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const path = join(dir, name);
        const leads = await readLeads(path);
        const kept = leads.filter((lead) => key(lead.email) !== key(email));
        if (kept.length === leads.length) continue;
        removed += leads.length - kept.length;
        if (kept.length === 0) await rm(path, { force: true });
        else await writeAtomic(path, JSON.stringify(kept));
      }
      return removed;
    },

    async count(artifactId: ArtifactId) {
      return (await readLeads(pathFor(artifactId))).length;
    },

    async prune(capturedBeforeISO: string) {
      let removed = 0;
      const names = await readdir(dir).catch(() => [] as string[]);
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const path = join(dir, name);
        const leads = await readLeads(path);
        const kept = leads.filter((lead) => lead.capturedAt >= capturedBeforeISO);
        if (kept.length === leads.length) continue;
        removed += leads.length - kept.length;
        if (kept.length === 0) await rm(path, { force: true });
        else await writeAtomic(path, JSON.stringify(kept));
      }
      return removed;
    },
  };
}
