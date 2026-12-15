/**
 * A deterministic walk through the default tool surface, used by tests/mcp-responses.test.ts to prove that a
 * mount which opts into nothing answers byte for byte what it answered before ADR 0011 PR 2. The recorded
 * output (tests/fixtures/mcp-default-baseline.json) was captured from the commit before that change, using only
 * options that existed then.
 */

import { createArtifactTools, type ToolOptions } from '../src/mcp/tools.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createEventService } from '../src/application/events.ts';
import { nodeRuntime, collectingEvents } from '../src/adapters/runtime/node.ts';
import type { Deps } from '../src/application/artifacts.ts';
import type { ArtifactId } from '../src/domain/artifact/artifact.ts';

const PAGE = '<!doctype html><html><head><title>T</title></head><body><h1>Hello</h1><p>World</p></body></html>';

export function scenarioDeps(): Deps {
  const adapter = createMemoryAdapter();
  const clock = { now: () => new Date('2026-01-01T00:00:00.000Z') };
  let artifacts = 0;
  let shares = 0;
  const log = createEventService({ log: adapter.events, clock, downstream: collectingEvents() });
  return {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    state: adapter.state,
    events: log,
    caps: { grants: adapter.grants, docs: adapter.docs, tickets: adapter.tickets },
    runtime: nodeRuntime({
      secret: 'test-secret-value-0123456789',
      events: log,
      clock,
      ids: {
        artifactId: () => `art_${String(++artifacts).padStart(16, '0')}` as ArtifactId,
        threadId: () => `thr_${String(artifacts).padStart(16, '0')}` as never,
        shareToken: () => `share${String(++shares).padStart(38, '0')}`,
      },
    }),
  };
}

/** Every tool answer the scenario produced, in order, as plain JSON. */
export async function runScenario(extra: Partial<ToolOptions> = {}): Promise<unknown[]> {
  const tools = createArtifactTools(scenarioDeps(), { auth: anonymousAuth('alex'), baseUrl: 'https://kit.example', ...extra });
  const out: unknown[] = [{ specs: tools.specs }];
  const call = async (name: string, args: Record<string, unknown>) => {
    out.push({ name, args, result: await tools.call(name, args) });
  };
  await call('artifact_publish', { title: 'Q1 plan', html: PAGE, description: 'first' });
  await call('artifact_publish', { title: 'With capabilities', html: PAGE, capabilities: { db: {} } });
  await call('artifact_get', { id: 'art_0000000000000001' });
  await call('artifact_get', { id: 'art_0000000000000001', version: 9 });
  await call('artifact_update', { id: 'art_0000000000000001', expectedVersion: 1, edits: [{ oldStr: 'Hello', newStr: 'Hi' }], title: 'Q1 plan v2' });
  await call('artifact_update', { id: 'art_0000000000000001', expectedVersion: 1, html: PAGE });
  await call('artifact_list', {});
  await call('artifact_search', { query: 'Hi' });
  await call('artifact_share', { id: 'art_0000000000000001' });
  await call('artifact_share', { id: 'art_0000000000000001' });
  await call('artifact_share', { id: 'art_0000000000000001', rotate: true, password: 'hunter2hunter2' });
  await call('artifact_get', { id: 'art_0000000000000001' });
  await call('artifact_unshare', { id: 'art_0000000000000001' });
  await call('artifact_unshare', { id: 'art_0000000000000001' });
  await call('artifact_upload_url', { operation: 'publish', title: 'Big' });
  await call('artifact_upload_url', { operation: 'update', id: 'art_0000000000000001', expectedVersion: 2 });
  await call('artifact_comments', { id: 'art_0000000000000001' });
  await call('artifact_review', { id: 'art_0000000000000001' });
  await call('artifact_state_set', { id: 'art_0000000000000001', key: 'k', value: 'v' });
  await call('artifact_state_get', { id: 'art_0000000000000001', key: 'k' });
  await call('webhook_list', {});
  await call('artifact_delete', { id: 'art_0000000000000002' });
  await call('artifact_nope', {});
  await call('artifact_publish', { title: '', html: PAGE });
  return JSON.parse(JSON.stringify(out));
}
