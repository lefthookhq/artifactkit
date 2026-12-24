/** Access requests in memory: the reference implementation of `AccessRequestStore`. */

import type { AccessRequest, AccessRequestStatus, AccessRequestStore } from '../../ports/index.ts';

export function createMemoryAccessRequestStore(): AccessRequestStore {
  const rows = new Map<string, AccessRequest>();
  const key = (artifactId: string, email: string) => `${artifactId}|${email.trim().toLowerCase()}`;

  return {
    async put(request) {
      rows.set(key(request.artifactId, request.email), { ...request, email: request.email.trim().toLowerCase() });
    },
    async get(artifactId, email) {
      const row = rows.get(key(artifactId, email));
      return row ? { ...row } : null;
    },
    async list(artifactId, options = {}) {
      return [...rows.values()]
        .filter((row) => row.artifactId === artifactId)
        .filter((row) => (options.status ? row.status === options.status : true))
        .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
        .slice(0, options.limit ?? 100)
        .map((row) => ({ ...row }));
    },
    async removeArtifact(artifactId) {
      let n = 0;
      for (const [k, row] of [...rows]) {
        if (row.artifactId === artifactId) {
          rows.delete(k);
          n += 1;
        }
      }
      return n;
    },
    async removePerson(email) {
      let n = 0;
      for (const [k, row] of rows) {
        if (row.email.toLowerCase() !== email.toLowerCase()) continue;
        rows.delete(k);
        n += 1;
      }
      return n;
    },
  };
}

export type { AccessRequestStatus };
