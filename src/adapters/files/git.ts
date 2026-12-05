/**
 * A file source over a git repository, read-only, at one ref. It reads objects, never the work tree:
 * no checkout, no index, no hooks, no filters (no smudge, no textconv), and nothing it runs can write.
 *
 * It shells out to the `git` CLI with `execFile` (an argument VECTOR: no shell, so no quoting to get
 * wrong). The three things that could still go wrong are closed one by one:
 *
 *  - OPTION INJECTION: the ref is validated against a conservative pattern that cannot start with `-`,
 *    resolved with `--end-of-options`, and only the resulting full hex commit id is used afterwards;
 *    object ids passed to `cat-file` come from git's own output and are re-checked as hex.
 *  - PATHSPEC MAGIC: a page-supplied path is NEVER passed as a pathspec. Directories are addressed as
 *    the tree-ish `<commit>:<path>` and files are found by exact name in their parent's listing, so
 *    `:(glob)`, `*` and friends are only ever file names.
 *  - AMBIENT CONFIG: a clean environment (no global or system config, no prompts, no optional locks).
 *
 * Symlinks (mode 120000) and submodules are omitted: a symlink blob is a path string, and following it
 * is exactly what this adapter must not do. The same path grammar and secret deny-list apply as for
 * every other source. `revision` is the blob id, so it changes exactly when contents do.
 *
 * Limits: a blob over `maxBlobBytes` (default 64 MiB) is `too_large` to read, because a range read of
 * one object still loads it; the ref is resolved on every call unless `pin` is set.
 */

import { execFile } from 'node:child_process';
import { notFoundFile, fileError } from '../../domain/files/errors.ts';
import { downloadRefusal, isSecretPath, looksLikePrivateKey } from '../../domain/files/deny.ts';
import { MAX_DOWNLOAD_BYTES, MAX_LIST_SCAN, MAX_READ_BYTES } from '../../domain/files/limits.ts';
import { normaliseListOptions, pageOf, readWindow, type ListedEntry } from '../../domain/files/listing.ts';
import { joinSourcePath, parseSourcePath, sourceBasename } from '../../domain/files/paths.ts';
import type { FileSource } from '../../ports/index.ts';

export interface GitFileSourceOptions {
  /** A repository: a work tree (its `.git` is used) or a bare repository. */
  readonly repo: string;
  /** A branch, tag or commit to read. Default `HEAD`. */
  readonly ref?: string;
  /** Resolve the ref once and keep that commit, instead of following a moving branch. */
  readonly pin?: boolean;
  /** The git binary. Default `git`. */
  readonly git?: string;
  readonly maxBlobBytes?: number;
  readonly timeoutMs?: number;
}

const REF = /^(?!-)[A-Za-z0-9._/@^~{}-]{1,200}$/;
const HEX = /^[0-9a-f]{40,64}$/;

/** One `ls-tree --long -z` record: `<mode> <type> <oid> <size>\t<name>`. */
interface TreeRecord {
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
  readonly size: number;
  readonly name: string;
}

function parseTree(output: Buffer): TreeRecord[] {
  const out: TreeRecord[] = [];
  for (const record of output.toString('utf8').split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    const m = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40,64}) +(\d+|-)$/.exec(record.slice(0, tab));
    if (tab < 0 || !m) continue;
    out.push({ mode: m[1] as string, type: m[2] as string, oid: m[3] as string, size: m[4] === '-' ? 0 : Number(m[4]), name: record.slice(tab + 1) });
  }
  return out;
}

export function createGitFileSource(options: GitFileSourceOptions): FileSource {
  const ref = options.ref ?? 'HEAD';
  if (!REF.test(ref)) throw new Error(`"${ref}" is not an acceptable git ref`);
  const bin = options.git ?? 'git';
  const maxBlob = options.maxBlobBytes ?? 64 * 1024 * 1024;
  const timeout = options.timeoutMs ?? 15_000;

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    LC_ALL: 'C',
  };

  /** Run git; resolve stdout, or `null` when git says the object or path is not there. */
  const git = (args: readonly string[], maxBuffer = 16 * 1024 * 1024): Promise<Buffer | null> =>
    new Promise((resolve, reject) => {
      execFile(bin, ['-C', options.repo, '--no-pager', ...args], { env, encoding: 'buffer', maxBuffer, timeout, windowsHide: true }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const failure = error as { code?: unknown; killed?: boolean; message: string };
        if (failure.code === 'ENOENT') return reject(new Error(`git is not available (${bin})`));
        if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(fileError('too_large', 'that is too large for this source to serve'));
        if (failure.killed) return reject(new Error('git timed out'));
        // Exit 128 is git's "fatal: ..." (bad object, bad path). Anything else is a real failure to surface.
        if (typeof failure.code === 'number' && failure.code === 128 && /(not a valid object|does not exist|unknown revision|bad revision|Not a valid|exists on disk, but not in|path .* does not exist|invalid object name|not a tree object|needed a single revision)/i.test(stderr.toString())) return resolve(null);
        reject(new Error(`git failed: ${stderr.toString().split('\n')[0] ?? failure.message}`));
      });
    });

  let pinned: Promise<string> | undefined;
  const resolveCommit = async (): Promise<string> => {
    const run = async (): Promise<string> => {
      const out = await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
      const sha = out?.toString('utf8').trim() ?? '';
      if (!HEX.test(sha)) throw fileError('not_found', 'the configured ref does not exist in this repository');
      return sha;
    };
    if (!options.pin) return run();
    return (pinned ??= run().catch((error) => {
      pinned = undefined;
      throw error;
    }));
  };

  /** The entries of the tree at `commit:path` (the root when `segments` is empty). Null when there is no such tree. */
  async function tree(commit: string, segments: readonly string[], recursive: boolean): Promise<TreeRecord[] | null> {
    const treeish = segments.length === 0 ? commit : `${commit}:${joinSourcePath(segments)}`;
    const out = await git(['ls-tree', '-z', '--long', ...(recursive ? ['-r', '-t'] : []), '--end-of-options', treeish]);
    return out === null ? null : parseTree(out);
  }

  /** Find one entry by exact name in its parent's listing. */
  async function entryAt(commit: string, segments: readonly string[]): Promise<TreeRecord | null> {
    const parent = await tree(commit, segments.slice(0, -1), false);
    return parent?.find((e) => e.name === segments[segments.length - 1]) ?? null;
  }

  async function blob(oid: string): Promise<Uint8Array> {
    if (!HEX.test(oid)) throw notFoundFile();
    const out = await git(['cat-file', 'blob', oid], maxBlob + 1);
    if (out === null) throw notFoundFile();
    return new Uint8Array(out.buffer, out.byteOffset, out.length);
  }

  async function fileEntry(segments: readonly string[]): Promise<{ commit: string; entry: TreeRecord }> {
    if (segments.length === 0) throw fileError('bad_request', 'that path is a folder');
    if (isSecretPath(segments)) throw notFoundFile();
    const commit = await resolveCommit();
    const entry = await entryAt(commit, segments);
    if (!entry || entry.mode === '120000' || entry.type === 'commit') throw notFoundFile();
    if (entry.type === 'tree') throw fileError('bad_request', 'that path is a folder');
    return { commit, entry };
  }

  return {
    capabilities: { readOnly: true, contentAddressedRevisions: true, reportsCreatedAt: false, maxReadBytes: Math.min(MAX_READ_BYTES, maxBlob) },

    async list(listOptions) {
      const opts = normaliseListOptions(listOptions);
      const segments = parseSourcePath(opts.path);
      if (isSecretPath(segments)) throw notFoundFile();
      const commit = await resolveCommit();
      if (segments.length > 0) {
        // A file where a folder was asked for is a malformed call, not a missing path.
        const at = await entryAt(commit, segments);
        if (!at || at.mode === '120000' || at.type === 'commit') throw notFoundFile();
        if (at.type === 'blob') throw fileError('bad_request', 'that path is a file, not a folder');
      }
      const records = await tree(commit, segments, opts.recursive);
      if (records === null) throw notFoundFile();
      const entries: ListedEntry[] = [];
      for (const r of records) {
        if (entries.length > MAX_LIST_SCAN) throw fileError('too_large', 'that folder holds too many entries to list; list a sub-folder');
        if (r.mode === '120000' || r.type === 'commit') continue;
        const relSegments = r.name.split('/');
        const full = [...segments, ...relSegments];
        if (isSecretPath(full)) continue;
        entries.push({ path: joinSourcePath(full), isDirectory: r.type === 'tree', size: r.type === 'tree' ? 0 : r.size });
      }
      return pageOf(entries, { path: joinSourcePath(segments), recursive: opts.recursive, cursor: opts.cursor });
    },

    async read(path, readOptions) {
      const segments = parseSourcePath(path);
      const { entry } = await fileEntry(segments);
      if (entry.size > maxBlob) throw fileError('too_large', `this source does not serve files over ${maxBlob} bytes`);
      const bytes = await blob(entry.oid);
      if (looksLikePrivateKey(bytes.subarray(0, 128))) throw notFoundFile();
      const { offset, length } = readWindow(readOptions, bytes.length, MAX_READ_BYTES);
      return { bytes: bytes.slice(offset, offset + length), size: bytes.length, revision: entry.oid };
    },

    async download(path) {
      const segments = parseSourcePath(path);
      const { entry } = await fileEntry(segments);
      const name = sourceBasename(segments);
      if (entry.size > MAX_DOWNLOAD_BYTES) throw fileError('too_large', 'the file is over 512 MiB, the download limit');
      // The head decides magic-byte refusals; a blob too big to load is refused on size alone above.
      const bytes = entry.size <= maxBlob ? await blob(entry.oid) : new Uint8Array(0);
      if (looksLikePrivateKey(bytes.subarray(0, 128))) throw notFoundFile();
      const refusal = downloadRefusal(name, bytes.subarray(0, 8), entry.mode === '100755');
      if (refusal) throw fileError('bad_request', refusal);
      return { name, size: entry.size, revision: entry.oid };
    },
  };
}
