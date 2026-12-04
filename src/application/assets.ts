/**
 * The assets use cases: store, list, delete and read an artifact's assets, and decide who may fetch one
 * (ADR 0005, `assets`). Orchestration only: the rules are in `domain/assets`, the bytes behind
 * `AssetStore`. Level checks (writer-only) are the capability service's job before a module runs; what
 * is here is the per-artifact accounting that no single adapter should own.
 *
 * Tokens for `/_blob/<id>`: a page cannot send a header from an `<img>`, and cookies do not cross sites
 * reliably from a sandboxed frame, so the URL the host hands back carries a signed, artifact-scoped,
 * expiring `b` token. It opens that artifact's assets and nothing else (it is not a page view token).
 * The page's own `t` view token is accepted too, so a page that rebuilds `/_blob/<id>` from a stored id
 * can append the `t` it was itself loaded with.
 */

import type { ArtifactEvent } from '../domain/artifact/artifact.ts';
import { asArtifactId } from '../domain/artifact/artifact.ts';
import {
  ASSET_ID_PATTERN,
  DEFAULT_MAX_ASSET_BYTES,
  DEFAULT_MAX_ASSET_FILES,
  assetError,
  blobPath,
  inspectAsset,
  parseAssetRef,
} from '../domain/assets/assets.ts';
import { notFound } from '../domain/errors.ts';
import type { AssetStore, RateLimiter, StoredAsset } from '../ports/index.ts';
import { verifyViewToken, type Deps } from './artifacts.ts';

export interface AssetServiceOptions {
  /** Per-artifact count and byte budgets (`usage` reports them). */
  readonly maxFiles?: number;
  readonly maxBytes?: number;
  /** Optional upload/delete throttle, keyed by artifact and writer. Absent means unthrottled. */
  readonly limiter?: RateLimiter;
  /** How long a `/_blob` URL stays valid. Default 24 hours. */
  readonly blobTokenTtlSeconds?: number;
  /** Id source, injectable for tests. Default: 16 random bytes as 32 lowercase hex characters. */
  readonly newId?: () => string;
}

export interface AssetView {
  readonly id: string;
  readonly url: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
}

export interface UsageView {
  readonly files: number;
  readonly bytes: number;
  readonly maxFiles: number;
  readonly maxBytes: number;
}

const randomHex = (): string => {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

const BLOB_PREFIX = 'blob1';

export function createAssetService(deps: Deps, options: AssetServiceOptions = {}) {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_ASSET_FILES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ASSET_BYTES;
  const ttl = options.blobTokenTtlSeconds ?? 24 * 60 * 60;
  const newId = options.newId ?? randomHex;

  const store = (): AssetStore => {
    const s = deps.caps?.assets;
    if (!s) throw assetError('quota_or_state', 'This deployment has no asset store');
    return s;
  };
  const nowSeconds = (): number => Math.floor(deps.runtime.now().getTime() / 1000);
  const publish = (event: ArtifactEvent) => deps.runtime.events.publish([event]);

  /** Serialise per artifact where the runtime has a lock, so the quota check and the put cannot race. */
  const exclusive = <T>(artifactId: string, fn: () => Promise<T>): Promise<T> =>
    deps.runtime.lock ? deps.runtime.lock(`assets:${artifactId}`, fn) : fn();

  const throttle = (artifactId: string, by: string) => {
    if (!options.limiter) return;
    const decision = options.limiter.check(`assets|${artifactId}|${by}`, deps.runtime.now().getTime());
    if (!decision.allowed) throw assetError('rate_limited', `Too many asset calls; retry in ${decision.retryAfterSeconds}s`, { retryAfterMs: decision.retryAfterSeconds * 1000 });
  };

  async function mintBlobToken(artifactId: string): Promise<string> {
    return deps.runtime.signer.sign(`${BLOB_PREFIX}.${artifactId}.${nowSeconds() + ttl}`);
  }

  const view = (artifactId: string, asset: StoredAsset, token: string): AssetView => ({
    id: asset.id,
    url: `${blobPath(asset.id)}?b=${token}`,
    contentType: asset.contentType,
    sizeBytes: asset.sizeBytes,
    createdAt: asset.createdAt,
  });

  async function usageOf(artifactId: string): Promise<UsageView> {
    const used = await store().usage(artifactId);
    return { files: used.files, bytes: used.bytes, maxFiles, maxBytes };
  }

  return {
    maxFiles,
    maxBytes,

    mintBlobToken,

    async upload(artifactId: string, by: string, input: { type: string; bytes: Uint8Array }): Promise<AssetView> {
      throttle(artifactId, by);
      // Everything about the bytes is decided before anything is stored, and the stored bytes are the
      // inspected ones (a sanitised SVG), never the input.
      const inspected = inspectAsset(input);
      return exclusive(artifactId, async () => {
        const s = store();
        const used = await s.usage(artifactId);
        if (used.files + 1 > maxFiles) {
          throw assetError('quota_or_state', `This artifact already holds ${used.files} assets (the limit is ${maxFiles}). Delete assets nothing points at, then retry.`, { maxFiles });
        }
        if (used.bytes + inspected.bytes.length > maxBytes) {
          throw assetError('quota_or_state', `This artifact's asset storage is full (${used.bytes} of ${maxBytes} bytes). Delete assets nothing points at, or upload something smaller.`, { maxBytes });
        }
        const asset: StoredAsset = {
          id: newId(),
          contentType: inspected.contentType,
          sizeBytes: inspected.bytes.length,
          createdAt: deps.runtime.now().toISOString(),
        };
        await s.put(artifactId, asset, inspected.bytes);
        await publish({ type: 'artifact.asset.uploaded', id: asArtifactId(artifactId), assetId: asset.id, contentType: asset.contentType, bytes: asset.sizeBytes, by });
        return view(artifactId, asset, await mintBlobToken(artifactId));
      });
    },

    async list(artifactId: string): Promise<{ assets: AssetView[]; usage: UsageView }> {
      const s = store();
      const token = await mintBlobToken(artifactId);
      return { assets: (await s.list(artifactId)).map((a) => view(artifactId, a, token)), usage: await usageOf(artifactId) };
    },

    async delete(artifactId: string, by: string, ref: unknown): Promise<{ deleted: boolean }> {
      throttle(artifactId, by);
      const id = parseAssetRef(ref);
      const deleted = await store().delete(artifactId, id);
      if (deleted) await publish({ type: 'artifact.asset.deleted', id: asArtifactId(artifactId), assetId: id, by });
      return { deleted };
    },

    /** The bytes of one asset for a writer's chrome (the page cannot `fetch`; see `assets.read`). */
    async read(artifactId: string, ref: unknown): Promise<{ asset: StoredAsset; bytes: Uint8Array }> {
      const found = await store().get(artifactId, parseAssetRef(ref));
      if (!found) throw notFound('No such asset');
      return found;
    },

    /**
     * Orphan pruning hook. The caller supplies the ids still referenced (collect them from the `db`
     * documents with `referencedAssetIds`); every older asset NOT in that set is deleted. `graceMs`
     * protects a fresh upload whose `db` row has not been written yet. Returns the ids removed.
     */
    async prune(artifactId: string, by: string, input: { referenced: ReadonlySet<string>; graceMs?: number }): Promise<{ deleted: string[] }> {
      const s = store();
      const cutoff = deps.runtime.now().getTime() - (input.graceMs ?? 60 * 60 * 1000);
      const deleted: string[] = [];
      for (const asset of await s.list(artifactId)) {
        if (input.referenced.has(asset.id) || Date.parse(asset.createdAt) > cutoff) continue;
        if (await s.delete(artifactId, asset.id)) {
          deleted.push(asset.id);
          await publish({ type: 'artifact.asset.deleted', id: asArtifactId(artifactId), assetId: asset.id, by });
        }
      }
      return { deleted };
    },

    /**
     * Who may fetch `/_blob/<assetId>`: a valid `b` blob token or the page's own `t` view token, for an
     * artifact that still declares `assets`. Every failure is the same `not_found`, so a probe learns
     * nothing about which assets or artifacts exist.
     */
    async resolveBlob(input: { assetId: string; blobToken?: string | null; viewToken?: string | null }): Promise<{ artifactId: string; asset: StoredAsset }> {
      if (!ASSET_ID_PATTERN.test(input.assetId)) throw notFound('Not found');
      const now = nowSeconds();
      let artifactId: string | null = null;
      if (input.blobToken) {
        const cut = input.blobToken.lastIndexOf('.');
        if (cut > 0 && (await deps.runtime.signer.verify(input.blobToken.slice(0, cut), input.blobToken.slice(cut + 1)))) {
          const [prefix, id, exp] = input.blobToken.slice(0, cut).split('.');
          if (prefix === BLOB_PREFIX && id && exp && /^\d{1,12}$/.test(exp) && Number(exp) >= now) artifactId = id;
        }
      } else if (input.viewToken) {
        const claims = await verifyViewToken(deps, input.viewToken);
        if (claims && claims.exp >= now) artifactId = claims.id;
      }
      if (!artifactId) throw notFound('Not found');
      const meta = await deps.store.get(asArtifactId(artifactId)).catch(() => null);
      if (!meta || meta.capabilities?.assets === undefined) throw notFound('Not found');
      const asset = await store().head(artifactId, input.assetId);
      if (!asset) throw notFound('Not found');
      return { artifactId, asset };
    },

    async open(artifactId: string, assetId: string): Promise<{ asset: StoredAsset; bytes: Uint8Array }> {
      const found = await store().get(artifactId, assetId);
      if (!found) throw notFound('Not found');
      return found;
    },
  };
}

export type AssetService = ReturnType<typeof createAssetService>;
