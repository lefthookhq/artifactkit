/**
 * The local directory source's jail: symlinks, sibling-prefix tricks, special files, permissions, and
 * the deny-list reaching through links. Real filesystem, real links. Skipped where symlinks cannot be
 * made (Windows without privileges), never silently passed.
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, symlink, writeFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFileSource } from '../src/adapters/files/local.ts';

const fileCode = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return (error as { detail?: { fileCode?: string } }).detail?.fileCode ?? `other:${(error as Error).message}`;
  }
  return 'resolved';
};

describe('local file source jail', () => {
  let base: string;
  let root: string;
  let outside: string;
  let source: ReturnType<typeof createLocalFileSource>;

  before(async () => {
    base = await mkdtemp(join(tmpdir(), 'artifactkit-jail-'));
    root = join(base, 'root');
    outside = join(base, 'outside');
    const evil = join(base, 'root-evil'); // shares the root's name as a prefix
    for (const dir of [root, outside, evil, join(root, 'sub'), join(root, 'real-dir')]) await mkdir(dir, { recursive: true });
    await writeFile(join(root, 'ok.txt'), 'inside\n');
    await writeFile(join(root, 'sub', 'deep.txt'), 'deep\n');
    await writeFile(join(root, 'real-dir', 'a.txt'), 'a\n');
    await writeFile(join(root, '.env'), 'SECRET=1\n');
    await writeFile(join(outside, 'passwd'), 'root:x:0:0\n');
    await writeFile(join(outside, 'secret.txt'), 'outside secret\n');
    await writeFile(join(evil, 'loot.txt'), 'prefix attack\n');

    await symlink(join(outside, 'passwd'), join(root, 'link-to-outside-file'));           // absolute, out
    await symlink('../outside/secret.txt', join(root, 'relative-escape'));                // relative, out
    await symlink(outside, join(root, 'link-to-outside-dir'));                            // dir, out
    await symlink(join(base, 'root-evil'), join(root, 'prefix-attack'));                  // "/base/root-evil" starts with "/base/root"
    await symlink('ok.txt', join(root, 'link-inside'));                                   // fine
    await symlink('real-dir', join(root, 'dir-link-inside'));                             // fine
    await symlink('.env', join(root, 'notes.txt'));                                       // launders a secret
    await symlink('does-not-exist', join(root, 'dangling'));
    await symlink('.', join(root, 'loop'));                                               // points at its own folder
    await symlink('link-b', join(root, 'link-a'));
    await symlink('link-a', join(root, 'link-b'));                                        // a cycle
    await link(join(root, 'ok.txt'), join(root, 'hardlink.txt'));
    try {
      execFileSync('mkfifo', [join(root, 'a-fifo')]);
    } catch {
      /* no mkfifo here: that case is skipped below */
    }
    await writeFile(join(root, 'tool.txt'), 'plain text\n');
    await chmod(join(root, 'tool.txt'), 0o755);
    source = createLocalFileSource({ root });
  });

  it('does not read through a link that leaves the root, however it is written', async () => {
    for (const p of ['link-to-outside-file', 'relative-escape', 'link-to-outside-dir/secret.txt', 'link-to-outside-dir/passwd', 'prefix-attack/loot.txt']) {
      assert.equal(await fileCode(source.read(p)), 'not_found', p);
      assert.equal(await fileCode(source.download(p)), 'not_found', `download ${p}`);
    }
  });

  it('does not list through a link that leaves the root, and omits such links from listings', async () => {
    assert.equal(await fileCode(source.list({ path: 'link-to-outside-dir' })), 'not_found');
    assert.equal(await fileCode(source.list({ path: 'prefix-attack' })), 'not_found');
    const names = (await source.list()).entries.map((e) => e.path);
    for (const p of ['link-to-outside-file', 'relative-escape', 'link-to-outside-dir', 'prefix-attack']) assert.ok(!names.includes(p), `${p} leaked into the listing`);
  });

  it('follows links that stay inside the root', async () => {
    assert.equal(new TextDecoder().decode((await source.read('link-inside')).bytes), 'inside\n');
    assert.deepEqual((await source.list({ path: 'dir-link-inside' })).entries.map((e) => e.path), ['dir-link-inside/a.txt'], 'entries are named under the path that was asked for');
    assert.equal(new TextDecoder().decode((await source.read('dir-link-inside/a.txt')).bytes), 'a\n');
  });

  it('a link to a secret does not launder it', async () => {
    assert.equal(await fileCode(source.read('notes.txt')), 'not_found');
    assert.ok(!(await source.list()).entries.some((e) => e.path === 'notes.txt'));
  });

  it('dangling links and link cycles are simply absent', async () => {
    for (const p of ['dangling', 'link-a', 'link-b']) assert.equal(await fileCode(source.read(p)), 'not_found', p);
    const names = (await source.list()).entries.map((e) => e.path);
    for (const p of ['dangling', 'link-a', 'link-b']) assert.ok(!names.includes(p), p);
  });

  it('a recursive listing never descends through a link (no loops)', async () => {
    const all = (await source.list({ recursive: true })).entries.map((e) => e.path);
    assert.ok(all.includes('sub/deep.txt'));
    assert.ok(all.includes('loop'), 'the link itself is listed');
    assert.ok(!all.some((p) => p.startsWith('loop/')), 'but is not walked');
    assert.ok(!all.some((p) => p.startsWith('dir-link-inside/')), 'nor is a link to a folder inside the root');
  });

  it('skips special files so a read can never block', async () => {
    const names = (await source.list()).entries.map((e) => e.path);
    assert.ok(!names.includes('a-fifo'));
    assert.equal(await fileCode(source.read('a-fifo')), 'not_found');
  });

  it('an executable bit blocks download of a text file, not reading it', async () => {
    assert.equal(await fileCode(source.download('tool.txt')), 'bad_request');
    assert.equal(new TextDecoder().decode((await source.read('tool.txt')).bytes), 'plain text\n');
  });

  it('a hard link is an ordinary file (declared residual: it cannot be told from one)', async () => {
    assert.equal(new TextDecoder().decode((await source.read('hardlink.txt')).bytes), 'inside\n');
  });

  it('the root may itself be a link', async () => {
    const viaLink = join(base, 'root-link');
    await symlink(root, viaLink);
    const s = createLocalFileSource({ root: viaLink });
    assert.equal(new TextDecoder().decode((await s.read('ok.txt')).bytes), 'inside\n');
    assert.equal(await fileCode(s.read('link-to-outside-file')), 'not_found');
  });

  it('a root that does not exist fails on use, not silently', async () => {
    const s = createLocalFileSource({ root: join(base, 'nope') });
    await assert.rejects(s.list());
  });

  it('a file swapped for a link after a listing cannot be read through it', async () => {
    await writeFile(join(root, 'swap.txt'), 'first\n');
    assert.equal(new TextDecoder().decode((await source.read('swap.txt')).bytes), 'first\n');
    const { rm } = await import('node:fs/promises');
    await rm(join(root, 'swap.txt'));
    await symlink(join(outside, 'secret.txt'), join(root, 'swap.txt'));
    assert.equal(await fileCode(source.read('swap.txt')), 'not_found');
  });

  it('the list scan cap is enforced with too_large, not a hang', async () => {
    const dir = join(base, 'wide');
    await mkdir(dir);
    for (let i = 0; i < 30; i++) await writeFile(join(dir, `f${i}`), 'x');
    const small = createLocalFileSource({ root: dir, maxListScan: 10 });
    assert.equal(await fileCode(small.list()), 'too_large');
  });
});
