import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { collectingEvents, hmacSigner, nodeRuntime, randomIds } from '../src/adapters/runtime/node.ts';
import type { Deps } from '../src/application/artifacts.ts';
import { createKvAdapter, type KVNamespaceLike } from '../src/adapters/cloudflare/kv.ts';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const PAGE = '<!doctype html><html><head><title>T</title></head><body><h1>Hello</h1><p>World</p></body></html>';

export interface Harness {
  readonly deps: Deps;
  readonly events: ReturnType<typeof collectingEvents>;
  readonly root?: string;
}

export async function memoryHarness(): Promise<Harness> {
  const adapter = createMemoryAdapter();
  const events = collectingEvents();
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events }),
  };
  return { deps, events };
}

export async function fsHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'artifactkit-'));
  const adapter = createFsAdapter(root);
  const events = collectingEvents();
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events }),
  };
  return { deps, events, root };
}

export async function kvHarness(): Promise<Harness> {
  const events = collectingEvents();
  const kv = createKvAdapter(fakeKv());
  const deps: Deps = {
    store: kv.store,
    bodies: kv.bodies,
    comments: kv.comments,
    runtime: { now: () => new Date(), ids: randomIds, signer: hmacSigner('test-secret-value-0123456789'), events },
  };
  return { deps, events };
}

/** A KVNamespace standing in for Workers KV: eventual consistency modelled only where it matters. */
export function fakeKv(): KVNamespaceLike {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
    async list(options) {
      const prefix = options?.prefix ?? '';
      const limit = options?.limit ?? 1000;
      const names = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = options?.cursor ? Number(options.cursor) : 0;
      const page = names.slice(start, start + limit);
      const next = start + page.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: next >= names.length,
        ...(next < names.length ? { cursor: String(next) } : {}),
      };
    },
  };
}

/** A clock that returns a fixed instant, so timestamps and token expiry are assertable. */
export function frozenClock(iso = '2026-01-01T00:00:00.000Z') {
  let current = new Date(iso);
  return {
    now: () => current,
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
      return current;
    },
  };
}
