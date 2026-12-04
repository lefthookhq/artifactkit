/** The git source: a repository read at a ref, with nothing checked out and nothing the page names reaching a shell or a pathspec. */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitFileSource } from '../src/adapters/files/git.ts';
import { git } from './files-fixtures.ts';

const fileCode = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return (error as { detail?: { fileCode?: string } }).detail?.fileCode ?? `other:${(error as Error).message}`;
  }
  return 'resolved';
};

const commit = (dir: string, message: string) => {
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', message);
};

describe('git file source', () => {
  let dir: string;
  let second: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'artifactkit-gitsrc-'));
    git(dir, 'init', '-q', '-b', 'main');
    await mkdir(join(dir, 'docs'), { recursive: true });
    await writeFile(join(dir, 'docs', 'a.md'), 'version one\n');
    await writeFile(join(dir, 'ok.txt'), 'ok\n');
    await writeFile(join(dir, '*'), 'a file literally named star\n');
    await writeFile(join(dir, ':(glob)**'), 'pathspec magic as a name\n');
    await writeFile(join(dir, 'run.sh'), '#!/bin/sh\n');
    await chmod(join(dir, 'run.sh'), 0o755);
    await writeFile(join(dir, '.env'), 'SECRET=1\n');
    await symlink('/etc/passwd', join(dir, 'passwd-link'));
    await symlink('ok.txt', join(dir, 'ok-link'));
    commit(dir, 'one');
    git(dir, 'tag', 'v1');
    await writeFile(join(dir, 'docs', 'a.md'), 'version two\n');
    await writeFile(join(dir, 'uncommitted.txt'), 'only in the work tree\n');
    commit(dir, 'two');
    await writeFile(join(dir, 'untracked.txt'), 'never committed\n');
    second = git(dir, 'rev-parse', 'HEAD').trim();
  });

  it('reads objects at the ref, not the work tree', async () => {
    const head = createGitFileSource({ repo: dir });
    assert.equal(new TextDecoder().decode((await head.read('docs/a.md')).bytes), 'version two\n');
    const tagged = createGitFileSource({ repo: dir, ref: 'v1' });
    assert.equal(new TextDecoder().decode((await tagged.read('docs/a.md')).bytes), 'version one\n');
    assert.equal(await fileCode(tagged.read('uncommitted.txt')), 'not_found', 'added in a later commit');
    assert.equal(await fileCode(head.read('untracked.txt')), 'not_found', 'never committed, so not in the repository at all');
    assert.ok(!(await head.list()).entries.some((e) => e.path === 'untracked.txt'));
  });

  it('does not change the work tree or the index: no checkout side effects', async () => {
    const before = git(dir, 'status', '--porcelain=v1', '--untracked-files=all');
    const s = createGitFileSource({ repo: dir, ref: 'v1' });
    await s.list({ recursive: true });
    await s.read('docs/a.md');
    await s.download('ok.txt');
    assert.equal(git(dir, 'status', '--porcelain=v1', '--untracked-files=all'), before);
    assert.equal(git(dir, 'rev-parse', 'HEAD').trim(), second);
  });

  it('a pinned source keeps its commit when the branch moves; an unpinned one follows', async () => {
    const pinned = createGitFileSource({ repo: dir, ref: 'main', pin: true });
    const following = createGitFileSource({ repo: dir, ref: 'main' });
    assert.equal(new TextDecoder().decode((await pinned.read('docs/a.md')).bytes), 'version two\n');
    await writeFile(join(dir, 'docs', 'a.md'), 'version three\n');
    commit(dir, 'three');
    assert.equal(new TextDecoder().decode((await pinned.read('docs/a.md')).bytes), 'version two\n');
    assert.equal(new TextDecoder().decode((await following.read('docs/a.md')).bytes), 'version three\n');
  });

  it('omits symlinks: following one is exactly what this source must not do', async () => {
    const s = createGitFileSource({ repo: dir });
    const names = (await s.list()).entries.map((e) => e.path);
    assert.ok(!names.includes('passwd-link') && !names.includes('ok-link'));
    assert.equal(await fileCode(s.read('passwd-link')), 'not_found');
    assert.equal(await fileCode(s.read('ok-link')), 'not_found');
  });

  it('a path is never a pathspec: glob characters and magic are only names', async () => {
    const s = createGitFileSource({ repo: dir });
    assert.equal(new TextDecoder().decode((await s.read('*')).bytes), 'a file literally named star\n');
    assert.equal(new TextDecoder().decode((await s.read(':(glob)**')).bytes), 'pathspec magic as a name\n');
    assert.equal(await fileCode(s.read('docs/*')), 'not_found', 'a glob does not match docs/a.md');
    assert.equal(await fileCode(s.read('d*')), 'not_found');
    assert.equal(await fileCode(s.list({ path: 'do*' })), 'not_found');
    assert.equal(await fileCode(s.read(':(top)ok.txt')), 'not_found');
  });

  it('a hostile ref is refused at construction, and an unknown ref is not_found on use', async () => {
    for (const ref of ['--output=/tmp/x', '-h', '', 'a b', 'x;rm -rf /', '$(id)', 'a:b', 'a\nb']) {
      assert.throws(() => createGitFileSource({ repo: dir, ref }), /not an acceptable git ref/, JSON.stringify(ref));
    }
    assert.equal(await fileCode(createGitFileSource({ repo: dir, ref: 'no-such-branch' }).list()), 'not_found');
  });

  it('the executable mode refuses download; text mode does not', async () => {
    const s = createGitFileSource({ repo: dir });
    assert.equal(await fileCode(s.download('run.sh')), 'bad_request');
    assert.equal((await s.download('ok.txt')).name, 'ok.txt');
  });

  it('a repository that is not one fails loudly rather than listing the wrong thing', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'artifactkit-notrepo-'));
    await assert.rejects(createGitFileSource({ repo: empty }).list());
  });

  it('an empty repository (no commits) is not_found, not a crash', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'artifactkit-emptyrepo-'));
    git(fresh, 'init', '-q', '-b', 'main');
    assert.equal(await fileCode(createGitFileSource({ repo: fresh }).list()), 'not_found');
  });

  it('a missing git binary says so', async () => {
    await assert.rejects(createGitFileSource({ repo: dir, git: '/nonexistent/git' }).list(), /git is not available/);
  });
});
