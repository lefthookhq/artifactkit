/**
 * The PostHog adapter, pinned to the exact bytes it sends.
 *
 * The value of this file is not that a capture happens — it is that the payload cannot quietly grow.
 * Every assertion below is a statement about what leaves the process: an event name, a placeholder
 * actor, the artifact id, the version, the channel, the byte count, `$lib`. No HTML, no title, no IP,
 * no user agent.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  actorFromEvent,
  posthogTelemetry,
  telemetryEventSink,
  type FetchLike,
} from '../src/adapters/telemetry/index.ts';
import { asArtifactId, type ArtifactEvent } from '../src/domain/artifact/artifact.ts';

const ID = asArtifactId('art_0123456789abcdef');

function recorder(): { calls: { url: string; body: unknown; headers: Record<string, string> }[]; fetchImpl: FetchLike } {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, body: JSON.parse(init?.body ?? '{}'), headers: init?.headers ?? {} });
    return { ok: true, status: 200 };
  };
  return { calls, fetchImpl };
}

const viewed: ArtifactEvent = { type: 'artifact.viewed', id: ID, version: 2, channel: 'share' };
const updated: ArtifactEvent = { type: 'artifact.updated', id: ID, version: 3, by: 'person_1' };
const stateChanged: ArtifactEvent = { type: 'artifact.state.changed', id: ID, scope: 'artifact', key: 'zoom', bytes: 12, by: 'person_1' };
const shared: ArtifactEvent = { type: 'artifact.shared', id: ID, by: 'person_1' };

describe('posthog telemetry', () => {
  it('sends a view capture with exactly the contracted properties and $lib', async () => {
    const { calls, fetchImpl } = recorder();
    const sink = telemetryEventSink(posthogTelemetry({ apiKey: 'phc_test', host: 'https://eu.i.posthog.com/', fetchImpl }), {
      actor: actorFromEvent,
    });

    await sink.publish([viewed]);

    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call!.url, 'https://eu.i.posthog.com/i/v0/e/');
    const body = call!.body as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['api_key', 'distinct_id', 'event', 'properties', 'timestamp']);
    assert.equal(body.api_key, 'phc_test');
    assert.equal(body.event, 'artifact_viewed');
    assert.equal(body.distinct_id, 'viewer:share');
    assert.match(String(body.timestamp), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // The whole property set, not a subset: nothing else is allowed to ride along.
    assert.deepEqual(body.properties, {
      artifact_id: ID,
      version: 2,
      channel: 'share',
      $lib: 'artifactkit',
    });
  });

  it('keeps the property set explicit per event kind — bytes only where there are bytes', async () => {
    const { calls, fetchImpl } = recorder();
    const sink = telemetryEventSink(posthogTelemetry({ apiKey: 'phc_test', fetchImpl }), { actor: actorFromEvent });

    await sink.publish([updated, stateChanged, shared]);

    const bodies = calls.map((call) => (call.body as { event: string; properties: Record<string, unknown> }).properties);
    assert.deepEqual(bodies[0], { artifact_id: ID, version: 3, $lib: 'artifactkit' });
    assert.deepEqual(bodies[1], { artifact_id: ID, bytes: 12, $lib: 'artifactkit' });
    // `shared` has no version: the mapping must not invent one.
    assert.deepEqual(bodies[2], { artifact_id: ID, $lib: 'artifactkit' });
    assert.deepEqual(
      calls.map((call) => (call.body as { event: string }).event),
      // The name mapping only rewrites the leading `artifact.` (pre-existing behaviour); the state
      // event keeps its dot. Left alone deliberately: renaming a shipped event is a bigger change
      // than this one.
      ['artifact_updated', 'artifact_state.changed', 'artifact_shared'],
    );
  });

  it('uses the actor on events that have one and a channel placeholder on views', () => {
    assert.equal(actorFromEvent(updated), 'person_1');
    assert.equal(actorFromEvent(viewed), 'viewer:share');
    assert.equal(actorFromEvent({ type: 'artifact.viewed', id: ID, version: 1, channel: 'staff' }), 'viewer:staff');
  });

  it('throws when PostHog answers with an error status', async () => {
    const sink = telemetryEventSink(
      posthogTelemetry({ apiKey: 'phc_test', fetchImpl: async () => ({ ok: false, status: 401 }) }),
      { actor: actorFromEvent },
    );
    await assert.rejects(() => sink.publish([viewed]), /posthog capture failed: 401/);
  });
});
