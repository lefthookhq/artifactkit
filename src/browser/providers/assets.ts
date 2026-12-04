/**
 * The chrome's `assets` provider: wraps the HTTP provider so a page's upload (an ArrayBuffer, a typed
 * array or a Blob from structured clone) becomes the base64 the host's JSON route takes. Everything else
 * passes straight through. The size and type are re-checked here because the page is not trusted, and
 * because a refusal here costs no upload.
 */

import { checkSize, resolveUploadType } from '../../domain/assets/assets.ts';
import { encodeBase64 } from '../../domain/assets/base64.ts';
import { DomainError } from '../../domain/errors.ts';
import type { CapabilityProvider } from '../host.ts';

const coded = (error: unknown): Error & { code: string; detail: Record<string, unknown> } => {
  const e = error as DomainError;
  return Object.assign(new Error(e.message), { code: e.code ?? 'invalid', detail: e.detail ?? {} });
};

async function bytesOf(data: unknown): Promise<Uint8Array> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const blob = data as { arrayBuffer?: () => Promise<ArrayBuffer> } | null;
  if (blob && typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  throw Object.assign(new Error('upload needs the file bytes'), { code: 'invalid', detail: { assetCode: 'invalid_request' } });
}

export function createAssetsProvider(inner: CapabilityProvider): CapabilityProvider {
  return {
    async call(op, args) {
      if (op !== 'upload') return inner.call(op, args);
      let bytes: Uint8Array;
      let type: string;
      try {
        const rule = resolveUploadType(args.type, undefined);
        type = rule.type;
        bytes = await bytesOf(args.data);
        checkSize(rule, bytes.length);
      } catch (error) {
        throw error instanceof DomainError ? coded(error) : error;
      }
      return inner.call('upload', { type, data: encodeBase64(bytes) });
    },
  };
}
