/** Assets in memory: the reference `AssetStore`. Keys are `<artifactId>/<assetId>`, as the port says. */

import type { AssetStore, StoredAsset } from '../../ports/index.ts';

const MAX_OBJECT_BYTES = 64 * 1024 * 1024;

export function createMemoryAssetStore(): AssetStore {
  const rows = new Map<string, { asset: StoredAsset; bytes: Uint8Array }>();
  const key = (artifactId: string, id: string) => `${artifactId}/${id}`;
  const inArtifact = (artifactId: string): { asset: StoredAsset; bytes: Uint8Array }[] => {
    const prefix = `${artifactId}/`;
    return [...rows.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
  };
  const order = (a: StoredAsset, b: StoredAsset) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

  return {
    capabilities: { consistentListings: true, maxObjectBytes: MAX_OBJECT_BYTES },
    async put(artifactId, asset, bytes) {
      // A copy: a caller that reuses its buffer must not change what is stored.
      rows.set(key(artifactId, asset.id), { asset, bytes: bytes.slice() });
    },
    async get(artifactId, id) {
      const found = rows.get(key(artifactId, id));
      return found ? { asset: found.asset, bytes: found.bytes.slice() } : null;
    },
    async head(artifactId, id) {
      return rows.get(key(artifactId, id))?.asset ?? null;
    },
    async list(artifactId) {
      return inArtifact(artifactId).map((r) => r.asset).sort(order);
    },
    async delete(artifactId, id) {
      return rows.delete(key(artifactId, id));
    },
    async usage(artifactId) {
      const all = inArtifact(artifactId);
      return { files: all.length, bytes: all.reduce((n, r) => n + r.asset.sizeBytes, 0) };
    },
    async removeArtifact(artifactId) {
      const prefix = `${artifactId}/`;
      let n = 0;
      for (const k of [...rows.keys()]) {
        if (k.startsWith(prefix)) {
          rows.delete(k);
          n++;
        }
      }
      return n;
    },
  };
}
