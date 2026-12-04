/** The `files` domain rules: the path grammar, the deny-lists, paging and read windows. Pure. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { downloadRefusal, isSecretName, isSecretPath, looksLikePrivateKey, looksLikeProgram } from '../src/domain/files/deny.ts';
import { decodeCursor, encodeCursor, pageOf, readWindow, type ListedEntry } from '../src/domain/files/listing.ts';
import { parseSourcePath } from '../src/domain/files/paths.ts';

const fileCode = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return (error as { detail?: { fileCode?: string } }).detail?.fileCode ?? 'other';
  }
  return undefined;
};

describe('parseSourcePath', () => {
  it('accepts ordinary relative paths and the root', () => {
    assert.deepEqual(parseSourcePath(undefined), []);
    assert.deepEqual(parseSourcePath(''), []);
    assert.deepEqual(parseSourcePath('a'), ['a']);
    assert.deepEqual(parseSourcePath('src/lib/a.ts'), ['src', 'lib', 'a.ts']);
    assert.deepEqual(parseSourcePath('src/'), ['src'], 'one trailing slash is a folder written as a folder');
    assert.deepEqual(parseSourcePath('.hidden/.x'), ['.hidden', '.x']);
    assert.deepEqual(parseSourcePath('a b/ü.txt'), ['a b', 'ü.txt']);
    assert.deepEqual(parseSourcePath('%2e%2e/x'), ['%2e%2e', 'x'], 'never percent-decoded: it is an ordinary name');
    assert.deepEqual(parseSourcePath('ab:c'), ['ab:c']);
    assert.deepEqual(parseSourcePath(':(glob)*'), [':(glob)*'], 'pathspec magic is only ever a name');
  });

  const bad: [string, unknown][] = [
    ['dot-dot', '..'], ['leading dot-dot', '../etc/passwd'], ['inner dot-dot', 'a/../b'], ['trailing dot-dot', 'a/..'],
    ['dot', '.'], ['inner dot', 'a/./b'], ['dots', '...'], ['absolute', '/etc/passwd'], ['double slash', 'a//b'],
    ['only a slash', '/'], ['two trailing slashes', 'a//'], ['backslash', 'a\\b'], ['backslash traversal', '..\\..\\x'],
    ['windows drive', 'C:\\Windows'], ['windows drive slash', 'c:/x'], ['NUL', 'a\u0000b'], ['NUL at end', 'a.txt\u0000.png'],
    ['newline', 'a\nb'], ['tab', 'a\tb'], ['DEL', 'a\u007fb'], ['C1 control', 'a\u0085b'], ['line separator', 'a\u2028b'],
    ['a number', 5], ['an object', {}], ['an array', ['a']], ['null bytes via escape', '\u0000'],
    ['a long path', 'a/'.repeat(600)], ['a long segment', 'a'.repeat(300)],
  ];
  for (const [label, input] of bad) {
    it(`refuses ${label}`, () => {
      assert.equal(fileCode(() => parseSourcePath(input)), 'bad_request', JSON.stringify(input)?.slice(0, 60));
    });
  }
});

describe('deny-lists', () => {
  it('hides secrets by any path segment, case-insensitively', () => {
    for (const p of ['.env', '.ENV', '.env.local', '.env.production', 'app/.env', '.git', '.git/config', 'sub/.git/HEAD', '.ssh/id_rsa', 'id_ed25519', 'Id_RSA',
      'certs/server.pem', 'keys/a.KEY', 'store.p12', 'x/y.pfx', 'keystore.jks', '.aws/credentials', '.npmrc', '.netrc', 'infra/terraform.tfstate', '.git-credentials', '.gitconfig', 'vault.kdbx']) {
      assert.equal(isSecretPath(parseSourcePath(p)), true, p);
    }
  });
  it('does not hide ordinary files that merely look similar', () => {
    for (const n of ['.env.example', '.env.sample', '.env.template', '.gitignore', '.gitattributes', '.gitmodules', '.github', 'environment.md', 'key.md', 'monkey.ts', 'pem.txt', 'README.md', 'src', 'envelope.json']) {
      assert.equal(isSecretName(n), false, n);
    }
  });
  it('spots a private key by its first bytes', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    assert.equal(looksLikePrivateKey(enc('-----BEGIN RSA PRIVATE KEY-----\nMIIE')), true);
    assert.equal(looksLikePrivateKey(enc('-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl')), true);
    assert.equal(looksLikePrivateKey(enc('  \n-----BEGIN PRIVATE KEY-----')), true);
    assert.equal(looksLikePrivateKey(enc('-----BEGIN PUBLIC KEY-----\nMIIB')), false);
    assert.equal(looksLikePrivateKey(enc('# notes about -----BEGIN RSA PRIVATE KEY-----')), false);
  });
  it('refuses to offer programs for download, by name, mode bit and magic bytes', () => {
    const none = new Uint8Array(0);
    for (const n of ['run.sh', 'a.EXE', 'x.bat', 'setup.msi', 'app.js', 'mod.mjs', 'script.py', 'lib.dll', 'a.so', 'tool.jar', 'x.ps1', 'Setup.App']) assert.ok(downloadRefusal(n, none), n);
    assert.ok(downloadRefusal('plain.txt', none, true), 'executable bit');
    assert.ok(downloadRefusal('renamed.txt', new Uint8Array([0x4d, 0x5a, 0x90, 0x00])), 'MZ');
    assert.ok(downloadRefusal('renamed.txt', new Uint8Array([0x7f, 0x45, 0x4c, 0x46])), 'ELF');
    assert.ok(downloadRefusal('renamed.txt', new TextEncoder().encode('#!/bin/sh\n')), 'shebang');
    assert.ok(looksLikeProgram(new Uint8Array([0xcf, 0xfa, 0xed, 0xfe])), 'Mach-O');
    for (const n of ['notes.txt', 'data.csv', 'photo.png', 'a.ts', 'report.pdf', 'Makefile']) assert.equal(downloadRefusal(n, new TextEncoder().encode('hello')), null, n);
  });
});

describe('paging', () => {
  const entries = (n: number): ListedEntry[] => Array.from({ length: n }, (_, i) => ({ path: `f${String(i).padStart(4, '0')}`, isDirectory: false, size: i }));
  it('pages at 500 in path order and the last page has no cursor', () => {
    const at = { path: '', recursive: false, cursor: undefined as unknown };
    const first = pageOf(entries(1200).reverse(), at);
    assert.equal(first.entries.length, 500);
    assert.equal(first.entries[0]?.path, 'f0000');
    assert.ok(first.cursor);
    const second = pageOf(entries(1200), { ...at, cursor: first.cursor });
    assert.equal(second.entries[0]?.path, 'f0500');
    const third = pageOf(entries(1200), { ...at, cursor: second.cursor });
    assert.equal(third.entries.length, 200);
    assert.equal(third.cursor, undefined);
  });
  it('a cursor for a folder outside Latin-1 round-trips (it used to throw InvalidCharacterError from btoa)', () => {
    for (const folder of ['日本語', 'dossier/été', '😀/emoji', 'ディレクトリ/ファイル']) {
      const cursor = encodeCursor(500, folder, true);
      assert.match(cursor, /^[A-Za-z0-9_-]+$/, 'still URL-safe');
      assert.equal(decodeCursor(cursor, folder, true), 500);
      assert.equal(fileCode(() => decodeCursor(cursor, `${folder}x`, true)), 'bad_request');
    }
    assert.equal(encodeCursor(10, 'src', false), 'eyJvIjoxMCwiayI6ImY6c3JjIn0', 'ASCII cursors are byte-identical to what a bare btoa produced');
  });
  it('a cursor belongs to one listing, and malformed cursors are bad_request', () => {
    const cursor = encodeCursor(10, 'src', false);
    assert.equal(decodeCursor(cursor, 'src', false), 10);
    assert.equal(fileCode(() => decodeCursor(cursor, 'docs', false)), 'bad_request');
    assert.equal(fileCode(() => decodeCursor(cursor, 'src', true)), 'bad_request');
    for (const junk of ['x', '!!!', 'e30', 'eyJvIjotMSwiayI6ImY6In0', 5, 'A'.repeat(5000)]) assert.equal(fileCode(() => decodeCursor(junk, '', false)), 'bad_request', String(junk).slice(0, 20));
  });
  it('read windows validate offset and length', () => {
    assert.deepEqual(readWindow(undefined, 100, 1000), { offset: 0, length: 100 });
    assert.deepEqual(readWindow({ offset: 90 }, 100, 1000), { offset: 90, length: 10 });
    assert.deepEqual(readWindow({ offset: 100 }, 100, 1000), { offset: 100, length: 0 }, 'at the end is an empty read');
    assert.deepEqual(readWindow({ offset: 10, length: 5 }, 100, 1000), { offset: 10, length: 5 });
    for (const o of [{ offset: 101 }, { offset: -1 }, { offset: 1.5 }, { length: -1 }, { length: 1001 }, { offset: '1' as unknown as number }]) assert.equal(fileCode(() => readWindow(o, 100, 1000)), 'bad_request', JSON.stringify(o));
  });
});
