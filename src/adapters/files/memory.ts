/**
 * A file source over an in-memory map: the reference implementation of `FileSource`, used by tests and
 * docs. It applies exactly the shared rules (path grammar, secrets hidden, paging, windows, download
 * refusals), so it is also the yardstick the conformance suite holds the other adapters to.
 */

import { notFoundFile, fileError } from '../../domain/files/errors.ts';
import { downloadRefusal, isSecretPath, looksLikePrivateKey } from '../../domain/files/deny.ts';
import { MAX_DOWNLOAD_BYTES, MAX_LIST_SCAN, MAX_READ_BYTES } from '../../domain/files/limits.ts';
import { normaliseListOptions, pageOf, readWindow, type ListedEntry } from '../../domain/files/listing.ts';
import { joinSourcePath, parseSourcePath, sourceBasename } from '../../domain/files/paths.ts';
import type { FileSource } from '../../ports/index.ts';

const enc = new TextEncoder();

export function createMemoryFileSource(files: Readonly<Record<string, string | Uint8Array>>): FileSource {
  const table = new Map<string, Uint8Array>();
  for (const [path, content] of Object.entries(files)) {
    // The fixtures obey the same grammar; a bad fixture should fail loudly, not be silently unreachable.
    parseSourcePath(path);
    table.set(path, typeof content === 'string' ? enc.encode(content) : content);
  }
  const revisionOf = (bytes: Uint8Array): string => `m${bytes.length}-${Array.from(bytes.subarray(0, 64)).reduce((h, b) => (h * 31 + b) >>> 0, 7)}-${bytes.length > 64 ? Array.from(bytes.subarray(-64)).reduce((h, b) => (h * 31 + b) >>> 0, 11) : 0}`;

  const fileAt = (segments: readonly string[]): Uint8Array => {
    if (segments.length === 0) throw fileError('bad_request', 'that path is a folder');
    if (isSecretPath(segments)) throw notFoundFile();
    const path = joinSourcePath(segments);
    const bytes = table.get(path);
    if (!bytes) {
      const prefix = `${path}/`;
      if ([...table.keys()].some((k) => k.startsWith(prefix) && !isSecretPath(parseSourcePath(k)))) throw fileError('bad_request', 'that path is a folder');
      throw notFoundFile();
    }
    if (looksLikePrivateKey(bytes.subarray(0, 128))) throw notFoundFile();
    return bytes;
  };

  return {
    capabilities: { readOnly: true, contentAddressedRevisions: true, reportsCreatedAt: false, maxReadBytes: MAX_READ_BYTES },

    async list(options) {
      const opts = normaliseListOptions(options);
      const base = parseSourcePath(opts.path);
      const basePath = joinSourcePath(base);
      if (isSecretPath(base)) throw notFoundFile();
      const prefix = basePath === '' ? '' : `${basePath}/`;
      if (basePath !== '' && table.has(basePath)) throw fileError('bad_request', 'that path is a file, not a folder');

      const entries = new Map<string, ListedEntry>();
      let any = basePath === '';
      let scanned = 0;
      for (const [path, bytes] of table) {
        if (!path.startsWith(prefix)) continue;
        // Listings hide by NAME; a private key's contents are checked when it is read (like the other adapters).
        if (isSecretPath(parseSourcePath(path))) continue;
        any = true;
        if (++scanned > MAX_LIST_SCAN) throw fileError('too_large', 'that folder holds too many entries to list; list a sub-folder');
        const rest = path.slice(prefix.length).split('/');
        const depth = opts.recursive ? rest.length : 1;
        for (let d = 1; d <= depth; d++) {
          const isFile = d === rest.length;
          const entryPath = prefix + rest.slice(0, d).join('/');
          if (!entries.has(entryPath)) entries.set(entryPath, { path: entryPath, isDirectory: !isFile, size: isFile ? bytes.length : 0 });
        }
      }
      if (!any) throw notFoundFile();
      return pageOf([...entries.values()], { path: basePath, recursive: opts.recursive, cursor: opts.cursor });
    },

    async read(path, options) {
      const bytes = fileAt(parseSourcePath(path));
      const { offset, length } = readWindow(options, bytes.length, MAX_READ_BYTES);
      return { bytes: bytes.slice(offset, offset + length), size: bytes.length, revision: revisionOf(bytes) };
    },

    async download(path) {
      const segments = parseSourcePath(path);
      const bytes = fileAt(segments);
      const name = sourceBasename(segments);
      const refusal = downloadRefusal(name, bytes.subarray(0, 8));
      if (refusal) throw fileError('bad_request', refusal);
      if (bytes.length > MAX_DOWNLOAD_BYTES) throw fileError('too_large', 'the file is over 512 MiB, the download limit');
      return { name, size: bytes.length, revision: revisionOf(bytes) };
    },
  };
}
