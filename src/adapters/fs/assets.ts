/**
 * Assets on the filesystem: `<root>/assets/<artifactId>/<assetId>.bin` plus `<assetId>.json` for the
 * record. Same layout idea as the other fs adapters; one process owns the directory.
 *
 * The ids are untrusted until proven otherwise: an artifact id must match `ARTIFACT_ID_PATTERN` and an
 * asset id `ASSET_ID_PATTERN` BEFORE either is joined into a path, so neither can carry `..` or a
 * separator. Writes go to a temp file and are renamed into place, bytes first, so a record never points
 * at bytes that are not there (the reverse leaves an unlisted orphan blob, which `removeArtifact` clears).
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ARTIFACT_ID_PATTERN } from '../../domain/artifact/artifact.ts';
import { ASSET_ID_PATTERN } from '../../domain/assets/assets.ts';
import { invalid } from '../../domain/errors.ts';
import type { AssetStore, StoredAsset } from '../../ports/index.ts';

const MAX_OBJECT_BYTES = 256 * 1024 * 1024;

export function createFsAssetStore(root: string): AssetStore {
  const dir = (artifactId: string): string => {
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) throw invalid('Not an artifact id', { artifactId });
    return join(root, 'assets', artifactId);
  };
  const names = (artifactId: string, id: string) => {
    if (!ASSET_ID_PATTERN.test(id)) throw invalid('Not an asset id', { id });
    const base = join(dir(artifactId), id);
    return { bin: `${base}.bin`, meta: `${base}.json` };
  };
  const missing = (error: unknown) => (error as { code?: string }).code === 'ENOENT';
  const readMeta = async (path: string): Promise<StoredAsset | null> => {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as StoredAsset;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  };
  const all = async (artifactId: string): Promise<StoredAsset[]> => {
    let files: string[];
    try {
      files = await readdir(dir(artifactId));
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    const out: StoredAsset[] = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const meta = await readMeta(join(dir(artifactId), file));
      if (meta) out.push(meta);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  };

  return {
    capabilities: { consistentListings: true, maxObjectBytes: MAX_OBJECT_BYTES },
    async put(artifactId, asset, bytes) {
      const { bin, meta } = names(artifactId, asset.id);
      await mkdir(dir(artifactId), { recursive: true });
      const tmp = `${bin}.${process.pid}.tmp`;
      await writeFile(tmp, bytes);
      await rename(tmp, bin);
      const tmpMeta = `${meta}.${process.pid}.tmp`;
      await writeFile(tmpMeta, JSON.stringify(asset), 'utf8');
      await rename(tmpMeta, meta);
    },
    async get(artifactId, id) {
      const { bin, meta } = names(artifactId, id);
      const asset = await readMeta(meta);
      if (!asset) return null;
      try {
        return { asset, bytes: new Uint8Array(await readFile(bin)) };
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async head(artifactId, id) {
      return readMeta(names(artifactId, id).meta);
    },
    list: all,
    async delete(artifactId, id) {
      const { bin, meta } = names(artifactId, id);
      const existed = (await readMeta(meta)) !== null;
      // The record goes first: once it is gone the asset is unlisted and unservable even if the unlink of the bytes fails.
      await rm(meta, { force: true });
      await rm(bin, { force: true });
      return existed;
    },
    async usage(artifactId) {
      const rows = await all(artifactId);
      return { files: rows.length, bytes: rows.reduce((n, a) => n + a.sizeBytes, 0) };
    },
    async removeArtifact(artifactId) {
      const n = (await all(artifactId)).length;
      await rm(dir(artifactId), { recursive: true, force: true });
      return n;
    },
  };
}
