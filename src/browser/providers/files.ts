/**
 * The chrome's `files` provider. `list` and `read` pass through to the host; `download` is done HERE,
 * because only the chrome may ask the person and hand a file to their device:
 *
 *   1. ask the host to vet the path (`download` preflight: no programs, size cap) -> name, size, revision;
 *   2. show the name and size and let the person choose; no is `declined`, and never auto-retried;
 *   3. read the bytes in ranges, stopping with `changed` if the revision moves mid-way;
 *   4. save through the same `save` the downloads provider uses.
 *
 * The page receives `{status: 'saved'}` and never the bytes. One undecided prompt at a time, as with
 * `downloads`: a second call while one is open is `rate_limited`.
 */

import { decodeBase64 } from '../../domain/assets/base64.ts';
import { sanitizeFilename } from '../../domain/downloads/downloads.ts';
import { MAX_DOWNLOAD_BYTES, MAX_READ_BYTES } from '../../domain/files/limits.ts';
import type { CapabilityProvider } from '../host.ts';

export interface FilesProviderOptions {
  /** Ask the person. Same shape as the downloads provider's `confirm`, and normally the same function. */
  readonly confirm: (offer: { filename: string; bytes: number }) => Promise<boolean>;
  /** Hand the accepted file to the browser. Same shape as the downloads provider's `save`. */
  readonly save: (file: { filename: string; data: Blob }) => void | Promise<void>;
  /** Bytes per range read while saving. Default 8 MiB. */
  readonly chunkBytes?: number;
}

const coded = (code: string, message: string, detail: Record<string, unknown> = {}) => Object.assign(new Error(message), { code, detail });

export function createFilesProvider(inner: CapabilityProvider, options: FilesProviderOptions): CapabilityProvider {
  let prompting = false;
  const chunk = Math.min(options.chunkBytes ?? 8 * 1024 * 1024, MAX_READ_BYTES);

  async function download(path: unknown): Promise<unknown> {
    if (typeof path !== 'string' || path === '') throw coded('invalid', 'path is a non-empty string', { fileCode: 'bad_request' });
    if (prompting) throw coded('resource_exhausted', 'A save prompt is already open', { fileCode: 'rate_limited' });
    prompting = true;
    try {
      const offer = (await inner.call('download', { path })) as { name: string; size: number; revision: string };
      if (offer.size > MAX_DOWNLOAD_BYTES) throw coded('quota_exceeded', 'The file is over 512 MiB', { fileCode: 'too_large' });
      let filename: string;
      try {
        filename = sanitizeFilename(offer.name);
      } catch {
        throw coded('invalid', 'The file name cannot be saved', { fileCode: 'bad_request' });
      }
      if (!(await options.confirm({ filename, bytes: offer.size }))) throw coded('declined', 'The viewer declined the download', { fileCode: 'declined' });

      const parts: Uint8Array[] = [];
      let offset = 0;
      while (offset < offer.size) {
        const length = Math.min(chunk, offer.size - offset);
        const got = (await inner.call('read', { path, offset, length })) as { data: string; size: number; revision: string };
        if (got.revision !== offer.revision || got.size !== offer.size) throw coded('conflict', 'The file changed while it was being saved', { fileCode: 'changed' });
        const bytes = got.data === '' ? new Uint8Array(0) : decodeBase64(got.data, MAX_READ_BYTES);
        if (!bytes || bytes.length === 0) throw coded('conflict', 'The file changed while it was being saved', { fileCode: 'changed' });
        parts.push(bytes);
        offset += bytes.length;
      }
      await options.save({ filename, data: new Blob(parts as BlobPart[]) });
      return { status: 'saved' };
    } finally {
      prompting = false;
    }
  }

  return {
    call(op, args) {
      return op === 'download' ? download(args.path) : inner.call(op, args);
    },
  };
}
