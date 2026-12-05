/**
 * Where an artifact's uploaded assets live (ADR 0007, `assets`). Keyed `<artifactId>/<assetId>`: an
 * asset belongs to exactly one artifact and dies with it. The store keeps bytes and the four facts a
 * listing reports; it decides nothing. What may be stored (types, sizes, SVG sanitising, quota) is the
 * domain and the application layer, so every adapter gets the same rules for free.
 *
 * Callers pass ids they validated (`ASSET_ID_PATTERN`) and artifact ids that passed `asArtifactId`; an
 * adapter that touches a filesystem must still treat both as untrusted.
 */

export interface StoredAsset {
  readonly id: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  /** RFC 3339 UTC. */
  readonly createdAt: string;
}

export interface AssetUsage {
  readonly files: number;
  readonly bytes: number;
}

export interface AssetStoreCapabilities {
  /** Is a listing immediately consistent after a write? */
  readonly consistentListings: boolean;
  /** Largest object the store will hold; the application's 20 MiB cap must fit inside it. */
  readonly maxObjectBytes: number;
}

export interface AssetStore {
  readonly capabilities: AssetStoreCapabilities;
  /** Store or replace one asset. */
  put(artifactId: string, asset: StoredAsset, bytes: Uint8Array): Promise<void>;
  /** The bytes and record, or null. */
  get(artifactId: string, id: string): Promise<{ readonly asset: StoredAsset; readonly bytes: Uint8Array } | null>;
  /** The record alone (for ETags and range planning); null when absent. */
  head(artifactId: string, id: string): Promise<StoredAsset | null>;
  /** Oldest first, ties broken by id. */
  list(artifactId: string): Promise<StoredAsset[]>;
  /** True when something was removed. Idempotent. */
  delete(artifactId: string, id: string): Promise<boolean>;
  usage(artifactId: string): Promise<AssetUsage>;
  /** Drop every asset of an artifact (it was deleted). Returns how many went. */
  removeArtifact(artifactId: string): Promise<number>;
}
