/**
 * A file source over a local directory: rooted, jailed, read-only.
 *
 * THE JAIL. A request is a validated relative path (`parseSourcePath`: no `..`, no absolute path, no
 * backslash, no NUL). That alone is not enough, because the directory may contain symlinks, so every
 * access goes:
 *
 *   1. join the segments onto the root;
 *   2. `realpath` the result (which resolves every link on the way);
 *   3. require the real path to be the real root or to sit under it (compared with a trailing
 *      separator, so `/data/root-evil` is not "inside" `/data/root`);
 *   4. open the REAL path (never the requested one) with `O_NOFOLLOW`, then check the opened
 *      descriptor is a regular file and is the same inode `lstat` saw.
 *
 * Anything that fails to resolve inside the root is `not_found`: a link out of the tree, a missing
 * file and a denied one look the same. Listings simply omit entries that would not resolve inside.
 * The deny-list (`domain/files/deny.ts`) is applied to the requested path AND the resolved one, so
 * `notes.txt -> .env` does not launder a secret.
 *
 * Declared residual risks, so nobody assumes more than this gives: a race that swaps a directory for a
 * link between step 2 and step 4 is narrowed (O_NOFOLLOW on the last component, inode check) but not
 * eliminated for intermediate components, so the root must not be writable by anyone the page's
 * viewers do not already trust; hard links to files outside the root are indistinguishable from files
 * and are served; special files (sockets, FIFOs, devices) are skipped so a read can never block.
 * Case-insensitive filesystems are handled by the deny-list lower-casing names.
 */

import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import { sep, join } from 'node:path';
import { notFoundFile, fileError } from '../../domain/files/errors.ts';
import { downloadRefusal, isSecretPath, looksLikePrivateKey } from '../../domain/files/deny.ts';
import { MAX_DOWNLOAD_BYTES, MAX_LIST_DEPTH, MAX_LIST_SCAN, MAX_READ_BYTES } from '../../domain/files/limits.ts';
import { normaliseListOptions, pageOf, readWindow, type ListedEntry } from '../../domain/files/listing.ts';
import { joinSourcePath, parseSourcePath, sourceBasename } from '../../domain/files/paths.ts';
import type { FileSource } from '../../ports/index.ts';

export interface LocalFileSourceOptions {
  /** The directory to expose. Resolved with `realpath` on first use, so it may itself be a link. */
  readonly root: string;
  /** Lower the scan cap per listing (the default is the contract-wide `MAX_LIST_SCAN`). */
  readonly maxListScan?: number;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const revisionOf = (s: { size: number; mtimeMs: number; ino: number }): string => `l${s.size.toString(36)}-${Math.floor(s.mtimeMs).toString(36)}-${s.ino.toString(36)}`;

const isMissing = (error: unknown): boolean => {
  const code = (error as { code?: string }).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EACCES' || code === 'EPERM' || code === 'ENAMETOOLONG';
};

export function createLocalFileSource(options: LocalFileSourceOptions): FileSource {
  let rootReal: Promise<string> | undefined;
  const root = (): Promise<string> => (rootReal ??= realpath(options.root));
  const scanCap = Math.min(options.maxListScan ?? MAX_LIST_SCAN, MAX_LIST_SCAN);

  /** `a/b` relative to the real root, from an absolute real path inside it; null when outside. */
  const relativeInside = (base: string, real: string): string[] | null => {
    if (real === base) return [];
    const prefix = base.endsWith(sep) ? base : base + sep;
    return real.startsWith(prefix) ? real.slice(prefix.length).split(sep) : null;
  };

  /** Resolve a validated segment list to a real path inside the root, or throw not_found. */
  async function resolve(segments: readonly string[]): Promise<{ real: string; rel: readonly string[] }> {
    if (isSecretPath(segments)) throw notFoundFile();
    const base = await root();
    let real: string;
    try {
      real = await realpath(join(base, ...segments));
    } catch (error) {
      if (isMissing(error)) throw notFoundFile();
      throw error;
    }
    const rel = relativeInside(base, real);
    if (rel === null || isSecretPath(rel)) throw notFoundFile();
    return { real, rel };
  }

  async function openFile(segments: readonly string[]): Promise<{ handle: FileHandle; rel: readonly string[]; size: number; mtimeMs: number; ino: number; mode: number }> {
    const { real, rel } = await resolve(segments);
    let before;
    try {
      before = await lstat(real);
    } catch (error) {
      if (isMissing(error)) throw notFoundFile();
      throw error;
    }
    if (before.isDirectory()) throw fileError('bad_request', 'that path is a folder');
    if (!before.isFile()) throw notFoundFile(); // symlink (cannot be: realpath resolved it), socket, FIFO, device
    let handle: FileHandle;
    try {
      handle = await open(real, constants.O_RDONLY | NOFOLLOW);
    } catch (error) {
      if (isMissing(error)) throw notFoundFile();
      throw error;
    }
    try {
      const after = await handle.stat();
      if (!after.isFile() || after.ino !== before.ino || after.dev !== before.dev) throw fileError('changed', 'the file changed while it was being opened');
      return { handle, rel, size: after.size, mtimeMs: after.mtimeMs, ino: after.ino, mode: after.mode };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async function head(handle: FileHandle, size: number): Promise<Uint8Array> {
    const buf = Buffer.alloc(Math.min(128, size));
    if (buf.length === 0) return buf;
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  }

  return {
    capabilities: { readOnly: true, contentAddressedRevisions: false, reportsCreatedAt: true, maxReadBytes: MAX_READ_BYTES },

    async list(listOptions) {
      const opts = normaliseListOptions(listOptions);
      const segments = parseSourcePath(opts.path);
      const { real } = await resolve(segments);
      let top;
      try {
        top = await stat(real);
      } catch (error) {
        if (isMissing(error)) throw notFoundFile();
        throw error;
      }
      if (!top.isDirectory()) throw fileError('bad_request', 'that path is a file, not a folder');

      const base = await root();
      const out: ListedEntry[] = [];
      let scanned = 0;

      // Preorder, names sorted: deterministic so a stateless cursor means the same thing on every page.
      const walk = async (dirReal: string, relSegments: readonly string[], depth: number): Promise<void> => {
        let names: string[];
        try {
          names = (await readdir(dirReal)).sort();
        } catch (error) {
          if (isMissing(error)) return;
          throw error;
        }
        for (const name of names) {
          if (++scanned > scanCap) throw fileError('too_large', 'that folder holds too many entries to list; list a sub-folder');
          const childRel = [...relSegments, name];
          if (isSecretPath(childRel)) continue;
          const childPath = join(dirReal, name);
          let link;
          let info;
          try {
            link = await lstat(childPath);
            const target = link.isSymbolicLink() ? await realpath(childPath) : childPath;
            // A link counts only if it lands inside the root; otherwise it is not there at all.
            if (link.isSymbolicLink()) {
              const inside = relativeInside(base, target);
              if (inside === null || isSecretPath(inside)) continue;
            }
            info = link.isSymbolicLink() ? await stat(target) : link;
          } catch (error) {
            if (isMissing(error)) continue; // a dangling link, or something that vanished mid-walk
            throw error;
          }
          const isDirectory = info.isDirectory();
          if (!isDirectory && !info.isFile()) continue;
          out.push({
            path: joinSourcePath(childRel),
            isDirectory,
            size: isDirectory ? 0 : info.size,
            ...(Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0 ? { createdAt: info.birthtime.toISOString() } : {}),
          });
          // Never descend through a symlink: it could point back up the tree, and the folder it names is listed by its own path.
          if (opts.recursive && isDirectory && !link.isSymbolicLink()) {
            if (depth + 1 > MAX_LIST_DEPTH) throw fileError('too_large', 'that folder is nested too deeply to list recursively');
            await walk(childPath, childRel, depth + 1);
          }
        }
      };
      // Entries are named under the path the caller asked for, even when that folder is itself a link.
      await walk(real, segments, 0);
      return pageOf(out, { path: joinSourcePath(segments), recursive: opts.recursive, cursor: opts.cursor });
    },

    async read(path, readOptions) {
      const f = await openFile(parseSourcePath(path));
      try {
        if (looksLikePrivateKey(await head(f.handle, f.size))) throw notFoundFile();
        const { offset, length } = readWindow(readOptions, f.size, MAX_READ_BYTES);
        const buf = Buffer.alloc(length);
        let got = 0;
        while (got < length) {
          const { bytesRead } = await f.handle.read(buf, got, length - got, offset + got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        const after = await f.handle.stat();
        // Same size and mtime before and after: nothing wrote to it while we read. Otherwise say so.
        if (after.size !== f.size || after.mtimeMs !== f.mtimeMs) throw fileError('changed', 'the file changed while it was being read');
        return { bytes: new Uint8Array(buf.subarray(0, got)), size: f.size, revision: revisionOf(f) };
      } finally {
        await f.handle.close();
      }
    },

    async download(path) {
      const segments = parseSourcePath(path);
      const f = await openFile(segments);
      try {
        const first = await head(f.handle, f.size);
        if (looksLikePrivateKey(first)) throw notFoundFile();
        const name = sourceBasename(f.rel.length > 0 ? f.rel : segments);
        const refusal = downloadRefusal(sourceBasename(segments), first, (f.mode & 0o111) !== 0) ?? downloadRefusal(name, first);
        if (refusal) throw fileError('bad_request', refusal);
        if (f.size > MAX_DOWNLOAD_BYTES) throw fileError('too_large', 'the file is over 512 MiB, the download limit');
        return { name: sourceBasename(segments), size: f.size, revision: revisionOf(f) };
      } finally {
        await f.handle.close();
      }
    },
  };
}
