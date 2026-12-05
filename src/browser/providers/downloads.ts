/**
 * `downloads` runs in the chrome and nowhere else: the page offers a file, the viewer confirms the FINAL
 * name and size, and only then is anything saved. The page never downloads on its own.
 */

import { checkDownload, DownloadsRefusal, DEFAULT_MAX_DOWNLOAD_BYTES } from '../../domain/downloads/downloads.ts';
import type { CapabilityProvider } from '../host.ts';

export interface DownloadsProviderOptions {
  /** Ask the person. Resolve true to save. The name shown is the sanitised one; it may differ from the page's. */
  readonly confirm: (offer: { filename: string; bytes: number }) => Promise<boolean>;
  /** Hand the accepted file to the browser (an anchor download, the share sheet, a test double). */
  readonly save: (file: { filename: string; data: string | Blob | ArrayBuffer | ArrayBufferView }) => void | Promise<void>;
  readonly maxBytes?: number;
}

const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

const sizeOf = (data: unknown): number => {
  if (typeof data === 'string') return new TextEncoder().encode(data).length;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.size;
  return 0;
};

export function createDownloadsProvider(options: DownloadsProviderOptions): CapabilityProvider {
  let prompting = false; // one undecided prompt at a time, first wins
  return {
    async call(op, args) {
      if (op !== 'save') throw coded('capability_removed', `downloads has no operation "${op}"`);
      if (typeof args.request === 'string') throw coded('request_unknown', 'This view has no open export request');
      const data = args.data as string | Blob | ArrayBuffer | ArrayBufferView;
      let filename: string;
      const bytes = sizeOf(data);
      try {
        filename = checkDownload({ filename: args.filename, bytes }, options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES).filename;
      } catch (error) {
        if (error instanceof DownloadsRefusal) throw coded(error.code, error.message);
        throw error;
      }
      if (prompting) throw coded('rate_limited', 'A save prompt is already open');
      prompting = true;
      try {
        if (!(await options.confirm({ filename, bytes }))) throw coded('declined', 'The viewer declined the download');
        await options.save({ filename, data });
        return { status: 'saved' };
      } finally {
        prompting = false;
      }
    },
  };
}
