/**
 * Leads in memory — the reference implementation and the one the gate tests use.
 *
 * One map per artifact, keyed by the lowercased address: an address that arrives twice in different
 * cases is one lead, which is the whole reason the key is not the string as typed.
 */

import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { Lead, LeadStore } from '../../ports/index.ts';

export interface MemoryLeadStore extends LeadStore {
  /** Everything, for assertions. Outer key is the artifact id, inner key the lowercased address. */
  readonly inspect: ReadonlyMap<string, ReadonlyMap<string, Lead>>;
}

const key = (email: string) => email.trim().toLowerCase();

export function createMemoryLeadStore(): MemoryLeadStore {
  const byArtifact = new Map<string, Map<string, Lead>>();

  return {
    capabilities: { dedupesEmail: true, consistentListings: true },
    inspect: byArtifact,

    async record(lead: Lead) {
      const list = byArtifact.get(lead.artifactId) ?? new Map<string, Lead>();
      const entry = key(lead.email);
      if (list.has(entry)) return false;
      list.set(entry, lead);
      byArtifact.set(lead.artifactId, list);
      return true;
    },

    async list(artifactId: ArtifactId) {
      return [...(byArtifact.get(artifactId)?.values() ?? [])].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
    },

    async removeArtifact(artifactId: ArtifactId) {
      const count = byArtifact.get(artifactId)?.size ?? 0;
      byArtifact.delete(artifactId);
      return count;
    },

    async removePerson(email: string) {
      let removed = 0;
      for (const [artifactId, list] of byArtifact) {
        if (list.delete(key(email))) removed++;
        if (list.size === 0) byArtifact.delete(artifactId);
      }
      return removed;
    },

    async count(artifactId: ArtifactId) {
      return byArtifact.get(artifactId)?.size ?? 0;
    },

    async prune(capturedBeforeISO: string) {
      let removed = 0;
      for (const [artifactId, list] of byArtifact) {
        for (const [entry, lead] of list) {
          if (lead.capturedAt >= capturedBeforeISO) continue;
          list.delete(entry);
          removed++;
        }
        if (list.size === 0) byArtifact.delete(artifactId);
      }
      return removed;
    },
  };
}
