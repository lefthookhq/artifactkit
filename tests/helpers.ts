import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { collectingEvents, nodeRuntime } from '../src/adapters/runtime/node.ts';
import type { Deps } from '../src/application/artifacts.ts';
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
