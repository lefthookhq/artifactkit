/**
 * The conformance suite for `FileSource`: memory, local directory and git run exactly these tests.
 * An adapter that cannot pass is not finished (CONTRIBUTING.md).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BIG, UNICODE_DIR, builders, enc, unicodeBuilders } from './files-fixtures.ts';

const fileCode = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return (error as { detail?: { fileCode?: string } }).detail?.fileCode ?? `other:${(error as Error).message}`;
  }
  return 'resolved';
};

for (const [name, fresh] of builders) {
  // Building a repository with 1,200 files is the slow part, so read-only tests share one; the test that
  // modifies a file asks for its own.
  let shared: ReturnType<typeof fresh> | undefined;
  const build = () => (shared ??= fresh());
  describe(`[${name}] FileSource`, () => {
    it('is read-only by construction: there is no write verb on it', async () => {
      const { source } = await build();
      assert.deepEqual(Object.keys(source).sort(), ['capabilities', 'download', 'list', 'read']);
      assert.equal(source.capabilities.readOnly, true);
    });

    it('lists the root in path order, with folders and sizes, and without secrets', async () => {
      const { source } = await build();
      const { entries, cursor } = await source.list();
      assert.equal(cursor, undefined);
      assert.deepEqual(entries.map((e) => e.path), ['.env.example', 'README.md', 'big', 'bin', 'certs', 'docs', 'many', 'notes', 'renamed.txt', 'src']);
      assert.deepEqual(entries.filter((e) => e.isDirectory).map((e) => e.path), ['big', 'bin', 'certs', 'docs', 'many', 'notes', 'src']);
      assert.equal(entries.find((e) => e.path === 'README.md')?.size, enc('# Hello\n\nA project.\n').length);
      assert.equal(entries.find((e) => e.path === 'src')?.size, 0);
      const names = entries.map((e) => e.path);
      assert.ok(!names.includes('.env') && !names.includes('.git'));
    });

    it('lists a folder and a nested folder; secrets inside are hidden', async () => {
      const { source } = await build();
      assert.deepEqual((await source.list({ path: 'src' })).entries.map((e) => e.path), ['src/index.ts', 'src/util']);
      assert.deepEqual((await source.list({ path: 'src/util/' })).entries.map((e) => e.path), ['src/util/helpers.ts']);
      assert.deepEqual((await source.list({ path: 'certs' })).entries.map((e) => e.path), ['certs/README.txt']);
    });

    it('lists recursively, including folders, still without secrets', async () => {
      const { source } = await build();
      const all = (await source.list({ path: 'docs', recursive: true })).entries.map((e) => `${e.isDirectory ? 'd' : 'f'}:${e.path}`);
      assert.deepEqual(all, ['f:docs/guide.md', 'd:docs/img', 'f:docs/img/logo.png']);
      const deep: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await source.list({ recursive: true, ...(cursor ? { cursor } : {}) });
        deep.push(...page.entries.map((e) => e.path));
        if (!(cursor = page.cursor)) break;
      }
      assert.ok(deep.includes('src/util/helpers.ts'));
      assert.ok(!deep.some((p) => p.endsWith('server.pem') || p === '.env' || p.startsWith('.git/')), deep.filter((p) => p.includes('pem') || p.includes('env')).join());
    });

    it('pages at 500, stably, to the last entry; a cursor works only for its own listing', async () => {
      const { source } = await build();
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await source.list({ path: 'many', ...(cursor ? { cursor } : {}) });
        assert.ok(page.entries.length <= 500);
        seen.push(...page.entries.map((e) => e.path));
        cursor = page.cursor;
        pages++;
      } while (cursor);
      assert.equal(pages, 3);
      assert.equal(seen.length, 1200);
      assert.equal(new Set(seen).size, 1200);
      assert.deepEqual(seen, [...seen].sort());
      const first = await source.list({ path: 'many' });
      assert.equal(await fileCode(source.list({ path: 'docs', cursor: first.cursor as string })), 'bad_request');
      assert.equal(await fileCode(source.list({ path: 'many', recursive: true, cursor: first.cursor as string })), 'bad_request');
      assert.equal(await fileCode(source.list({ path: 'many', cursor: 'garbage' })), 'bad_request');
    });

    it('list: a file is bad_request, a missing path and a secret folder are not_found', async () => {
      const { source } = await build();
      assert.equal(await fileCode(source.list({ path: 'README.md' })), 'bad_request');
      assert.equal(await fileCode(source.list({ path: 'nope' })), 'not_found');
      assert.equal(await fileCode(source.list({ path: '.git' })), 'not_found');
      assert.equal(await fileCode(source.list({ path: 'a/b/c/d' })), 'not_found');
    });

    it('reads whole files, ranges and the empty read at the end', async () => {
      const { source } = await build();
      const whole = await source.read('README.md');
      assert.equal(new TextDecoder().decode(whole.bytes), '# Hello\n\nA project.\n');
      assert.equal(whole.size, whole.bytes.length);
      assert.ok(whole.revision.length > 0);
      assert.equal(new TextDecoder().decode((await source.read('README.md', { offset: 2, length: 5 })).bytes), 'Hello');
      assert.equal(new TextDecoder().decode((await source.read('README.md', { offset: 15 })).bytes), 'ect.\n'.slice(0, whole.size - 15));
      const end = await source.read('README.md', { offset: whole.size });
      assert.equal(end.bytes.length, 0);
      assert.equal(end.size, whole.size);
      assert.equal((await source.read('README.md', { length: 0 })).bytes.length, 0);
    });

    it('reads a large file in steps and reassembles it byte for byte under one revision', async () => {
      const { source } = await build();
      const parts: Uint8Array[] = [];
      let revision: string | undefined;
      let size = 0;
      for (let offset = 0; offset === 0 || offset < size; ) {
        const got = await source.read('big/data.bin', { offset, length: 1024 * 1024 });
        size = got.size;
        revision ??= got.revision;
        assert.equal(got.revision, revision);
        parts.push(got.bytes);
        offset += got.bytes.length;
      }
      assert.equal(size, BIG.length);
      const joined = new Uint8Array(size);
      let at = 0;
      for (const p of parts) { joined.set(p, at); at += p.length; }
      assert.deepEqual(joined, BIG);
    });

    it('read: bad windows are bad_request; folders are bad_request; missing is not_found', async () => {
      const { source } = await build();
      const size = (await source.read('README.md')).size;
      assert.equal(await fileCode(source.read('README.md', { offset: size + 1 })), 'bad_request');
      assert.equal(await fileCode(source.read('README.md', { offset: -1 })), 'bad_request');
      assert.equal(await fileCode(source.read('README.md', { length: 25 * 1024 * 1024 + 1 })), 'bad_request');
      assert.equal(await fileCode(source.read('README.md', { offset: 1.5 })), 'bad_request');
      assert.equal(await fileCode(source.read('src')), 'bad_request');
      assert.equal(await fileCode(source.read('')), 'bad_request');
      assert.equal(await fileCode(source.read('missing.txt')), 'not_found');
      assert.equal(await fileCode(source.read('src/missing.ts')), 'not_found');
      assert.equal(await fileCode(source.read('README.md/child')), 'not_found');
    });

    it('secrets are not_found everywhere, by name and by content, and look like any missing file', async () => {
      const { source } = await build();
      for (const path of ['.env', 'certs/server.pem', 'notes/key.txt', '.git/config', '.ENV']) {
        assert.equal(await fileCode(source.read(path)), 'not_found', `read ${path}`);
        assert.equal(await fileCode(source.download(path)), 'not_found', `download ${path}`);
      }
      assert.equal((await source.read('.env.example')).bytes.length > 0, true, 'documentation is not a secret');
      const error = await source.read('.env').catch((e: Error) => e);
      const missing = await source.read('nothing-here').catch((e: Error) => e);
      assert.equal((error as Error).message, (missing as Error).message, 'a denied file and a missing file are told apart by nobody');
    });

    it('revision changes when contents change, and only then', async () => {
      const built = await fresh();
      const a = await built.source.read('docs/guide.md');
      const again = await built.source.read('docs/guide.md');
      assert.equal(a.revision, again.revision);
      await built.change('docs/guide.md', '# Guide, revised and longer\n');
      const b = await built.source.read('docs/guide.md');
      assert.notEqual(b.revision, a.revision);
      assert.equal(new TextDecoder().decode(b.bytes), '# Guide, revised and longer\n');
    });

    it('download vets a file and returns what the save dialog shows; the bytes are not in it', async () => {
      const { source } = await build();
      const offer = await source.download('docs/guide.md');
      assert.deepEqual(Object.keys(offer).sort(), ['name', 'revision', 'size']);
      assert.equal(offer.name, 'guide.md');
      assert.equal(offer.size, enc('# Guide\n').length);
      assert.equal(offer.revision, (await source.read('docs/guide.md')).revision);
      assert.equal((await source.download('docs/img/logo.png')).name, 'logo.png');
    });

    it('download refuses programs by extension, mode and magic bytes, and folders', async () => {
      const { source } = await build();
      assert.equal(await fileCode(source.download('bin/run.sh')), 'bad_request');
      assert.equal(await fileCode(source.download('renamed.txt')), 'bad_request', 'an .exe renamed to .txt');
      assert.equal(await fileCode(source.download('src')), 'bad_request');
      assert.equal(await fileCode(source.download('missing.txt')), 'not_found');
      // But the same programs can still be READ as bytes: reading a script is not running it.
      assert.ok((await source.read('bin/run.sh')).bytes.length > 0);
    });

    const hostile: [string, string][] = [
      ['dot-dot', '..'], ['traversal', '../etc/passwd'], ['inner traversal', 'src/../../etc/passwd'], ['absolute', '/etc/passwd'],
      ['double slash', 'src//index.ts'], ['backslash', 'src\\index.ts'], ['windows traversal', '..\\..\\secret'], ['drive letter', 'C:\\x'],
      ['NUL byte', 'README.md\u0000.png'], ['dot', './README.md'], ['trailing dot-dot', 'src/..'], ['newline', 'a\nb'],
    ];
    for (const [label, path] of hostile) {
      it(`refuses ${label} on list, read and download`, async () => {
        const { source } = await build();
        assert.equal(await fileCode(source.list({ path })), 'bad_request', 'list');
        assert.equal(await fileCode(source.read(path)), 'bad_request', 'read');
        assert.equal(await fileCode(source.download(path)), 'bad_request', 'download');
      });
    }

    it('names that merely look like attacks are ordinary names: not_found, never a match', async () => {
      const { source } = await build();
      for (const path of ['%2e%2e/etc/passwd', ':(glob)*', '*', 'src/*', '?', ':(top)README.md', '~', '$HOME', '-rf', '--help', 'a b']) {
        assert.equal(await fileCode(source.read(path)), 'not_found', path);
      }
      assert.deepEqual((await source.list({ path: 'src' })).entries.map((e) => e.path), ['src/index.ts', 'src/util']);
    });
  });
}

for (const [name, fresh] of unicodeBuilders) {
  describe(`[${name}] FileSource listing cursor with non-Latin-1 names`, () => {
    it('pages a folder with a Unicode name and more than 500 entries, flat and recursive', async () => {
      const { source } = await fresh();
      for (const recursive of [false, true]) {
        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await source.list({ path: UNICODE_DIR, recursive, ...(cursor ? { cursor } : {}) });
          seen.push(...page.entries.map((e) => e.path));
          cursor = page.cursor;
          pages++;
        } while (cursor);
        assert.equal(pages, 2, `recursive=${recursive}`);
        assert.equal(new Set(seen).size, 620);
        assert.deepEqual(seen, [...seen].sort());
      }
      // the cursor is still bound to its own listing
      const first = await source.list({ path: UNICODE_DIR });
      assert.equal(await fileCode(source.list({ path: '日本語', cursor: first.cursor as string })), 'bad_request');
      assert.equal(await fileCode(source.list({ path: UNICODE_DIR, recursive: true, cursor: first.cursor as string })), 'bad_request');
    });
  });
}
