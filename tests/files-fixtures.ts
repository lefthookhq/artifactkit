/** One project tree, built three ways (memory, local directory, git repository) so one suite judges all three. */

import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGitFileSource } from '../src/adapters/files/git.ts';
import { createLocalFileSource } from '../src/adapters/files/local.ts';
import { createMemoryFileSource } from '../src/adapters/files/memory.ts';
import type { FileSource } from '../src/ports/index.ts';

const enc = (s: string) => new TextEncoder().encode(s);

export const BIG = Uint8Array.from({ length: 3 * 1024 * 1024 }, (_, i) => (i * 31 + (i >> 8)) & 0xff);

export function projectTree(): Record<string, string | Uint8Array> {
  const tree: Record<string, string | Uint8Array> = {
    'README.md': '# Hello\n\nA project.\n',
    'src/index.ts': 'export const a = 1;\n',
    'src/util/helpers.ts': 'export const b = 2;\n',
    'docs/guide.md': '# Guide\n',
    'docs/img/logo.png': Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
    '.env': 'TOKEN=super-secret\n',
    '.env.example': 'TOKEN=\n',
    'certs/README.txt': 'Certificates live here.\n',
    'certs/server.pem': 'not really a key\n',
    'notes/plain.txt': 'just notes\n',
    'notes/key.txt': '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n',
    'bin/run.sh': '#!/bin/sh\necho hi\n',
    'renamed.txt': Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]),
    'big/data.bin': BIG,
    'big/readme.txt': 'a folder with one big file\n',
  };
  for (let i = 0; i < 1200; i++) tree[`many/f${String(i).padStart(4, '0')}.txt`] = `file ${i}\n`;
  return tree;
}

export const EXECUTABLE = new Set(['bin/run.sh']);

async function writeTree(root: string, tree: Record<string, string | Uint8Array>): Promise<void> {
  for (const [path, content] of Object.entries(tree)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    if (EXECUTABLE.has(path)) await chmod(full, 0o755);
  }
}

export const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });

export interface Built {
  readonly source: FileSource;
  /** The directory or repository on disk, when there is one. */
  readonly dir?: string;
  /** Change a file's content so the next read must report a new revision. */
  change(path: string, content: string): Promise<void>;
}

export const buildersFor = (treeOf: () => Record<string, string | Uint8Array>): [string, () => Promise<Built>][] => [
  ['memory', async () => {
    const tree = treeOf();
    let source = createMemoryFileSource(tree);
    return { get source() { return source; }, async change(path, content) { tree[path] = content; source = createMemoryFileSource(tree); } };
  }],
  ['local', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'artifactkit-files-'));
    await writeTree(dir, treeOf());
    await mkdir(join(dir, '.git'), { recursive: true });
    await writeFile(join(dir, '.git', 'config'), '[remote "origin"]\n\turl = https://user:token@example.com/x.git\n');
    return {
      source: createLocalFileSource({ root: dir }),
      dir,
      async change(path, content) {
        await new Promise((r) => setTimeout(r, 15)); // a distinct mtime
        await writeFile(join(dir, path), content);
      },
    };
  }],
  ['git', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'artifactkit-git-'));
    await writeTree(dir, treeOf());
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'init');
    return {
      source: createGitFileSource({ repo: dir }),
      dir,
      async change(path, content) {
        await writeFile(join(dir, path), content);
        git(dir, 'add', '-A');
        git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'change');
      },
    };
  }],
];

export const builders = buildersFor(projectTree);

/** A folder whose name is outside Latin-1 and holds more than one page, for the listing cursor. */
export const UNICODE_DIR = '日本語/ディレクトリ';
export const unicodeBuilders = buildersFor(() => {
  const tree: Record<string, string | Uint8Array> = { 'README.md': 'x\n' };
  for (let i = 0; i < 620; i++) tree[`${UNICODE_DIR}/ファイル${String(i).padStart(4, '0')}.txt`] = `n ${i}\n`;
  return tree;
});

export { enc };
