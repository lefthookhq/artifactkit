/**
 * A `DocStore` over any `StateStore` (ADR 0005): a document is the state entry `db:<encoded path>` in
 * the reserved scope `db`, and the document's `version` is the entry's `rev`. Memory, filesystem and
 * KV therefore get `db` on day one, with the limits below stated rather than hidden.
 *
 * What this adapter honestly is:
 *  - `nativeQuery: false`. A query scans one collection (list, then read each). Bounded by
 *    `maxDocsPerCollection`; past it the application answers `resource_exhausted`.
 *  - `atomicBatch: false`. There is no `batch`; the application applies writes in order and reports
 *    how many landed if one fails.
 *  - Conditional PUT is as atomic as the underlying `putIfRev` (memory and Postgres yes; the
 *    filesystem only within one process; KV not at all, where it throws `unsupported`). A conditional
 *    REMOVE is read-compare-remove: not atomic in any backend, because `StateStore` has no
 *    compare-and-delete.
 *  - A path encodes to at most 240 characters (state keys are capped at 256), so deeply nested or very
 *    long ids can be refused here although the path grammar allows 1000 bytes. Native adapters lift it.
 */

import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { StoredDoc } from '../../domain/db/document.ts';
import { invalid, unsupported } from '../../domain/errors.ts';
import type { DocStore, DocStoreCapabilities, StateStore } from '../../ports/index.ts';

export const DB_SCOPE = 'db';
const MAX_KEY = 240;

const KEEP = /[A-Za-z0-9_-]/;

const encodeSegment = (segment: string): string => {
  let out = '';
  for (const ch of segment) {
    if (KEEP.test(ch)) out += ch;
    else for (const byte of new TextEncoder().encode(ch)) out += `.${byte.toString(16).padStart(2, '0')}`;
  }
  return out;
};

const decodeSegment = (encoded: string): string => {
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; ) {
    if (encoded[i] === '.') {
      bytes.push(Number.parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 3;
    } else {
      bytes.push(encoded.charCodeAt(i));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
};

/** `tasks/t1` -> `db:tasks:t1`. Segments never contain `:` after encoding, so the join is unambiguous. */
export const docKey = (path: string): string => `db:${path.split('/').map(encodeSegment).join(':')}`;
export const pathOfKey = (key: string): string => key.slice(3).split(':').map(decodeSegment).join('/');

const collectionPrefix = (collectionPath: string): string => `${docKey(collectionPath)}:`;

export interface DocStoreOverStateOptions {
  readonly maxDocsPerCollection?: number;
  /** Set false for a state store without `putIfRev` (KV): conditional writes then throw `unsupported`. */
  readonly atomicConditionalWrite?: boolean;
}

export function docStoreOverState(state: StateStore, options: DocStoreOverStateOptions = {}): DocStore {
  const capabilities: DocStoreCapabilities = {
    nativeQuery: false,
    atomicBatch: false,
    atomicConditionalWrite: options.atomicConditionalWrite ?? true,
    maxDocsPerCollection: options.maxDocsPerCollection ?? 1000,
  };

  const keyFor = (path: string): string => {
    const key = docKey(path);
    if (key.length > MAX_KEY) throw invalid('That path is too long for this deployment\'s document store; use shorter ids', { path });
    return key;
  };

  const read = async (artifactId: string, key: string): Promise<StoredDoc | null> => {
    const entry = await state.get(artifactId as ArtifactId, DB_SCOPE, key);
    return entry ? (JSON.parse(entry.value) as StoredDoc) : null;
  };

  const entryOf = (artifactId: string, doc: StoredDoc) => {
    const value = JSON.stringify(doc);
    return {
      artifactId,
      scope: DB_SCOPE,
      key: keyFor(doc.path),
      value,
      rev: doc.version,
      bytes: new TextEncoder().encode(value).length,
      updatedAt: doc.updatedAt,
    };
  };

  return {
    capabilities,

    async get(artifactId, path) {
      const key = docKey(path);
      return key.length > MAX_KEY ? null : read(artifactId, key);
    },

    async put(artifactId, doc, opts) {
      const entry = entryOf(artifactId, doc);
      if (opts?.expectVersion === undefined) {
        await state.put(entry);
        return true;
      }
      if (!capabilities.atomicConditionalWrite) throw unsupported('This document store cannot make a conditional write atomically');
      return state.putIfRev(entry, opts.expectVersion);
    },

    async remove(artifactId, path, opts) {
      const key = keyFor(path);
      if (opts?.expectVersion !== undefined) {
        const current = await read(artifactId, key);
        if ((current?.version ?? null) !== opts.expectVersion) return false;
      }
      return state.remove(artifactId as ArtifactId, DB_SCOPE, key);
    },

    async list(artifactId, collectionPath) {
      const prefix = collectionPrefix(collectionPath);
      const summaries = await state.list(artifactId as ArtifactId, DB_SCOPE, prefix);
      // `list` is a key-prefix scan, so `tasks:t1:notes:n1` (a nested doc) matches the `tasks:` prefix.
      const direct = summaries.filter((s) => !s.key.slice(prefix.length).includes(':'));
      const docs: StoredDoc[] = [];
      for (const s of direct) {
        const doc = await read(artifactId, s.key);
        if (doc) docs.push(doc);
      }
      return docs;
    },

    async count(artifactId) {
      return (await state.list(artifactId as ArtifactId, DB_SCOPE, 'db:')).length;
    },

    async removeArtifact(artifactId) {
      const all = await state.list(artifactId as ArtifactId, DB_SCOPE, 'db:');
      for (const s of all) await state.remove(artifactId as ArtifactId, DB_SCOPE, s.key);
      return all.length;
    },
  };
}
