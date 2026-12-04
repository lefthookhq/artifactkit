/**
 * The page-side `assets` namespace (`await claude.use("assets")`), over the capability channel.
 *
 *   upload(blob, { type? }) -> { id, url, sizeBytes, contentType }
 *   list()                  -> { assets, usage }
 *   delete(ref)             -> { deleted }
 *   read(ref)               -> { bytes, contentType, sizeBytes }          (kit extension, see below)
 *
 * What travels: the page reads the blob into an ArrayBuffer and posts it to the chrome by structured
 * clone (no copy limit beyond the 20 MiB the type allows, checked HERE first so an obviously bad call
 * costs no round trip). The chrome turns it into base64 for the host. The type and size rules are the
 * domain's own, so the page, the chrome and the server cannot disagree; the server repeats them
 * because the page is not the party that has to be right.
 *
 * Errors are the contract's codes (`invalid_request`, `too_large`, `unsupported_type`, `quota_or_state`,
 * `rate_limited`, ...). The kit's coarse transport codes are mapped back through `detail.assetCode`.
 *
 * `read` is a kit extension: under `connect-src 'none'` a page cannot `fetch()` its own CSV from the
 * asset url, so it asks the chrome for the bytes.
 */

import { checkSize, parseAssetRef, resolveUploadType } from '../../domain/assets/assets.ts';
import { decodeBase64 } from '../../domain/assets/base64.ts';
import { DomainError } from '../../domain/errors.ts';
import type { CapBridge } from '../cap-bridge.ts';

export type AssetsErrorCode =
  | 'invalid_request' | 'too_large' | 'unsupported_type' | 'quota_or_state' | 'rate_limited' | 'upstream_auth'
  | 'capability_disabled' | 'store_unavailable' | 'upstream_error' | 'not_granted' | 'capability_removed' | 'transform_error';

const CODES = new Set<string>([
  'invalid_request', 'too_large', 'unsupported_type', 'quota_or_state', 'rate_limited', 'upstream_auth',
  'capability_disabled', 'store_unavailable', 'upstream_error', 'not_granted', 'capability_removed', 'transform_error',
]);

export interface AssetsFailure {
  code: AssetsErrorCode;
  message: string;
}

/** Any error from the bridge or the domain, in the contract's vocabulary. */
export function assetsFailure(error: unknown): AssetsFailure {
  const e = error as { code?: unknown; message?: unknown; detail?: unknown } | null;
  const message = typeof e?.message === 'string' ? e.message : 'The asset call failed';
  const detail = (error instanceof DomainError ? error.detail : e?.detail) as { assetCode?: unknown } | undefined;
  if (typeof detail?.assetCode === 'string' && CODES.has(detail.assetCode)) return { code: detail.assetCode as AssetsErrorCode, message };
  const code = typeof e?.code === 'string' ? e.code : '';
  if (CODES.has(code)) return { code: code as AssetsErrorCode, message };
  const mapped: AssetsErrorCode =
    code === 'invalid' ? 'invalid_request'
    : code === 'forbidden' ? 'not_granted'
    : code === 'quota_exceeded' ? 'quota_or_state'
    : code === 'resource_exhausted' ? 'rate_limited'
    : code === 'unsupported' ? 'capability_disabled'
    : code === 'unavailable' ? 'store_unavailable'
    : 'upstream_error';
  return { code: mapped, message };
}

const guarded = <T>(run: () => T): T => {
  try {
    return run();
  } catch (error) {
    throw assetsFailure(error);
  }
};

interface BlobLike {
  readonly size: number;
  readonly type: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

const isBlobLike = (value: unknown): value is BlobLike => {
  const v = value as Partial<BlobLike> | null;
  return typeof v === 'object' && v !== null && typeof v.size === 'number' && typeof v.type === 'string' && typeof v.arrayBuffer === 'function';
};

/** An upload moves up to 20 MiB through two hops; give it time that a lookup would not need. */
const UPLOAD_WAIT_MS = 120_000;

interface WireAsset { id: string; url: string; contentType: string; sizeBytes: number; createdAt: string }
interface WireUsage { files: number; bytes: number; maxFiles: number; maxBytes: number }

export function createAssetsNamespace(bridge: CapBridge) {
  const call = async (op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown> => {
    try {
      return await bridge.call('assets', op, args, timeoutMs === undefined ? undefined : { timeoutMs });
    } catch (error) {
      throw assetsFailure(error);
    }
  };

  return Object.freeze({
    upload: async (blob: Blob, options?: { type?: string }): Promise<{ id: string; url: string; sizeBytes: number; contentType: string }> => {
      if (!isBlobLike(blob)) throw assetsFailure({ code: 'invalid_request', message: 'upload takes a Blob or File' });
      const rule = guarded(() => resolveUploadType(options?.type, blob.type));
      guarded(() => checkSize(rule, blob.size));
      const data = await blob.arrayBuffer();
      return (await call('upload', { type: rule.type, data }, UPLOAD_WAIT_MS)) as { id: string; url: string; sizeBytes: number; contentType: string };
    },

    list: async (): Promise<{ assets: WireAsset[]; usage: WireUsage }> => (await call('list', {})) as { assets: WireAsset[]; usage: WireUsage },

    delete: async (ref: string): Promise<{ deleted: boolean }> => {
      const id = guarded(() => parseAssetRef(ref));
      return (await call('delete', { ref: id })) as { deleted: boolean };
    },

    read: async (ref: string): Promise<{ bytes: Uint8Array; contentType: string; sizeBytes: number }> => {
      const id = guarded(() => parseAssetRef(ref));
      const wire = (await call('read', { ref: id }, UPLOAD_WAIT_MS)) as { data: string; contentType: string; sizeBytes: number };
      const bytes = wire.data === '' ? new Uint8Array(0) : decodeBase64(wire.data, 64 * 1024 * 1024);
      if (!bytes) throw assetsFailure({ code: 'upstream_error', message: 'The host returned bytes that could not be decoded' });
      return { bytes, contentType: wire.contentType, sizeBytes: wire.sizeBytes };
    },
  });
}
