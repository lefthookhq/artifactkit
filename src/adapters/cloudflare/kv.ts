/**
 * Cloudflare KV adapter. Deliberately the weakest store in the repo, and honest about it:
 *
 *   atomicConditionalWrite: false   KV has no compare-and-set
 *   consistentListings:     false   listings propagate for up to ~60s
 *   transactionalBodies:    false   bodies and metadata are separate writes
 *
 * That is fine for a personal or team deployment with one writer, which is the shape most self-hosted
 * artifact servers take. A multi-instance deployment should use the Postgres adapter instead — the
 * use cases change nothing; the guarantees come from the store.
 */

import type { ArtifactId, ArtifactMeta } from '../../domain/artifact/artifact.ts';
import { selectVisible } from '../../domain/visibility.ts';
import { normalizeThread, type ThreadId, type ThreadState } from '../../domain/comment/thread.ts';
import type { ArtifactStore, BodyStore, CommentStore, StateStore, StoreMetadataOptions } from '../../ports/index.ts';
import { createKvStateStore } from './state.ts';
import { conflict } from '../../domain/errors.ts';

/** The slice of `KVNamespace` this adapter uses, so it can be faked in tests. */
export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export interface KvAdapter {
  readonly store: ArtifactStore;
  readonly bodies: BodyStore;
  readonly comments: CommentStore;
  readonly state: StateStore;
}

const metaKey = (id: string) => `meta/${id}`;
const bodyKey = (key: string) => `body/${key}`;
const shareKey = (token: string) => `share/${token}`;
const threadKey = (id: string) => `thread/${id}`;

async function allKeys(kv: KVNamespaceLike, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({ prefix, ...(cursor ? { cursor } : {}) });
    out.push(...page.keys.map((k) => k.name));
    if (page.list_complete) return out;
    cursor = page.cursor;
    if (!cursor) return out;
  }
}

export function createKvAdapter(kv: KVNamespaceLike, options: StoreMetadataOptions = {}): KvAdapter {
  const state = createKvStateStore(kv);
  const store: ArtifactStore = {
    capabilities: { atomicConditionalWrite: false, consistentListings: false, transactionalBodies: false, keepsRuntimeDeclaration: true, ...(options.keepsOwnerOrg === true ? { keepsOwnerOrg: true } : {}), ...(options.keepsVisibility === true ? { keepsVisibility: true } : {}) },

    async get(id) {
      const raw = await kv.get(metaKey(id));
      return raw ? (JSON.parse(raw) as ArtifactMeta) : null;
    },

    async put(meta, options) {
      const current = await kv.get(metaKey(meta.id));
      const existing = current ? (JSON.parse(current) as ArtifactMeta) : null;
      if (options?.expectVersion === null && existing) {
        throw conflict('An artifact with this id already exists', { id: meta.id });
      }
      if (typeof options?.expectVersion === 'number' && (existing?.version ?? null) !== options.expectVersion) {
        throw conflict('The artifact changed since it was read', {
          id: meta.id,
          expectedVersion: options.expectVersion,
          currentVersion: existing?.version ?? null,
        });
      }
      if (options?.expectUpdatedAt !== undefined && existing && existing.updatedAt !== options.expectUpdatedAt) {
        throw conflict('The artifact changed since it was read', { id: meta.id, expectedVersion: options.expectVersion ?? null, currentVersion: existing.version });
      }
      await kv.put(metaKey(meta.id), JSON.stringify(meta));
    },

    async remove(id) {
      await kv.delete(metaKey(id));
      const shares = await allKeys(kv, 'share/');
      for (const key of shares) {
        const raw = await kv.get(key);
        if (raw && JSON.parse(raw).id === id) await kv.delete(key);
      }
    },

    async list(owner, options) {
      const keys = await allKeys(kv, 'meta/');
      const metas = await Promise.all(keys.map(async (key) => {
        const raw = await kv.get(key);
        return raw ? (JSON.parse(raw) as ArtifactMeta) : null;
      }));
      return metas
        .filter((m): m is ArtifactMeta => m !== null && m.owner === owner)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, options?.limit ?? 50);
    },

    ...(options.keepsVisibility === true
      ? {
          async listVisible(query: { owner: string; org?: string; limit: number }) {
            const keys = await allKeys(kv, 'meta/');
            const metas = await Promise.all(keys.map(async (key) => {
              const raw = await kv.get(key);
              return raw ? (JSON.parse(raw) as ArtifactMeta) : null;
            }));
            return selectVisible(metas.filter((m): m is ArtifactMeta => m !== null), query);
          },
        }
      : {}),

    async putShare(token, id) {
      await kv.put(shareKey(token), JSON.stringify({ id }));
    },
    async resolveShare(token) {
      const raw = await kv.get(shareKey(token));
      return raw ? (JSON.parse(raw).id as ArtifactId) : null;
    },
    async removeShare(token) {
      await kv.delete(shareKey(token));
    },
  };

  const bodies: BodyStore = {
    async put(key, html) {
      await kv.put(bodyKey(key), html);
    },
    async get(key) {
      return kv.get(bodyKey(key));
    },
    async removeArtifact(id) {
      const keys = await allKeys(kv, `body/${id}/`);
      await Promise.all(keys.map((key) => kv.delete(key)));
      return keys.length;
    },
  };

  const comments: CommentStore = {
    keepsSuggestions: true, // a thread is stored whole, so there is nothing to add or to migrate
    async listThreads(artifactId) {
      const keys = await allKeys(kv, 'thread/');
      const threads = await Promise.all(keys.map(async (key) => {
        const raw = await kv.get(key);
        return raw ? (JSON.parse(raw) as ThreadState) : null;
      }));
      return threads
        .filter((t): t is ThreadState => t !== null && t.artifactId === artifactId)
        .map(normalizeThread)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async getThread(id: ThreadId) {
      const raw = await kv.get(threadKey(id));
      return raw ? normalizeThread(JSON.parse(raw) as ThreadState) : null;
    },
    async putThread(state) {
      await kv.put(threadKey(state.id), JSON.stringify(state));
    },
    async removeArtifact(artifactId) {
      // Threads are keyed by thread id, so the artifact's threads are found by reading them (as listThreads does).
      let removed = 0;
      for (const key of await allKeys(kv, 'thread/')) {
        const raw = await kv.get(key);
        if (!raw || (JSON.parse(raw) as ThreadState).artifactId !== artifactId) continue;
        await kv.delete(key);
        removed++;
      }
      return removed;
    },
  };

  return { store, bodies, comments, state };
}
