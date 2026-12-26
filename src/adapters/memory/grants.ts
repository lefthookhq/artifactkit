/** Grants in memory: the reference implementation of `GrantStore`. */

import { assertGrant, subjectKey, type Grant, type GrantSubject } from '../../domain/grant/grant.ts';
import type { GrantStore } from '../../ports/index.ts';

export function createMemoryGrantStore(): GrantStore {
  // artifactId -> subjectKey -> grant
  const rows = new Map<string, Map<string, Grant>>();
  return {
    capabilities: { consistentListings: true },
    async put(grant) {
      assertGrant(grant);
      const forArtifact = rows.get(grant.artifactId) ?? new Map<string, Grant>();
      forArtifact.set(subjectKey(grant.subject), grant);
      rows.set(grant.artifactId, forArtifact);
    },
    async remove(artifactId, subject: GrantSubject) {
      return rows.get(artifactId)?.delete(subjectKey(subject)) ?? false;
    },
    async list(artifactId) {
      return [...(rows.get(artifactId)?.values() ?? [])].sort((a, b) => subjectKey(a.subject).localeCompare(subjectKey(b.subject)));
    },
    async removePerson(email) {
      const subject = subjectKey({ kind: 'email', email });
      let n = 0;
      for (const forArtifact of rows.values()) if (forArtifact.delete(subject)) n++;
      return n;
    },
    async removeArtifact(artifactId) {
      const n = rows.get(artifactId)?.size ?? 0;
      rows.delete(artifactId);
      return n;
    },
  };
}
