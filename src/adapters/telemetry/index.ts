/**
 * Telemetry adapters. The `EventSink` port already carries exactly what a product wants to count —
 * published, updated, shared, unshared — so tracking is an adapter, not an instrumentation pass
 * through the domain.
 *
 * What is sent: event name, an opaque actor id, artifact id, version, byte count. What is not sent:
 * the HTML, the title, the description, or anything a reader typed. Two reasons — an artifact can
 * hold a customer's data, and a title is free text a person wrote.
 */

import type { ArtifactEvent } from '../../domain/artifact/artifact.ts';
import type { EventSink } from '../../ports/index.ts';

export interface TelemetryEvent {
  readonly name: string;
  readonly distinctId: string;
  readonly properties: Record<string, string | number | boolean>;
}

export interface Telemetry {
  capture(event: TelemetryEvent): Promise<void>;
}

export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number }>;

export const NO_TELEMETRY: Telemetry = { capture: async () => {} };

/** PostHog's capture endpoint. Batch endpoint deliberately unused: events here are low volume. */
export function posthogTelemetry(options: {
  readonly apiKey: string;
  readonly host?: string;
  readonly fetchImpl?: FetchLike;
}): Telemetry {
  const host = (options.host ?? 'https://us.i.posthog.com').replace(/\/$/, '');
  const doFetch = options.fetchImpl ?? (fetch as unknown as FetchLike);
  return {
    async capture(event) {
      const response = await doFetch(`${host}/i/v0/e/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          api_key: options.apiKey,
          event: event.name,
          distinct_id: event.distinctId,
          properties: { ...event.properties, $lib: 'artifactkit' },
          timestamp: new Date().toISOString(),
        }),
      });
      if (!response.ok) throw new Error(`posthog capture failed: ${response.status}`);
    },
  };
}

/** OTLP/HTTP (JSON) logs. Works with any collector — Grafana, Honeycomb, Datadog's OTLP intake. */
export function otelTelemetry(options: {
  readonly endpoint: string;
  readonly serviceName?: string;
  readonly headers?: Record<string, string>;
  readonly fetchImpl?: FetchLike;
}): Telemetry {
  const doFetch = options.fetchImpl ?? (fetch as unknown as FetchLike);
  return {
    async capture(event) {
      const now = String(Date.now() * 1_000_000);
      const response = await doFetch(options.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...options.headers },
        body: JSON.stringify({
          resourceLogs: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { stringValue: options.serviceName ?? 'artifactkit' } },
                ],
              },
              scopeLogs: [
                {
                  scope: { name: 'artifactkit' },
                  logRecords: [
                    {
                      timeUnixNano: now,
                      severityText: 'INFO',
                      body: { stringValue: event.name },
                      attributes: [
                        { key: 'actor.id', value: { stringValue: event.distinctId } },
                        ...Object.entries(event.properties).map(([key, value]) => ({
                          key,
                          value:
                            typeof value === 'number'
                              ? { intValue: String(value) }
                              : typeof value === 'boolean'
                                ? { boolValue: value }
                                : { stringValue: String(value) },
                        })),
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      if (!response.ok) throw new Error(`otel export failed: ${response.status}`);
    },
  };
}

/** Several sinks at once; a failure in one never blocks the others or the write that triggered it. */
export function fanout(...sinks: Telemetry[]): Telemetry {
  return {
    async capture(event) {
      await Promise.allSettled(sinks.map((sink) => sink.capture(event)));
    },
  };
}

/** The bridge: domain events → telemetry, with the shape fixed in one place. */
export function telemetryEventSink(telemetry: Telemetry, options: { readonly actor: (event: ArtifactEvent) => string }): EventSink {
  return {
    async publish(events) {
      await Promise.all(
        events.map((event) =>
          telemetry.capture({
            name: event.type.replace(/^artifact\./, 'artifact_'),
            distinctId: options.actor(event),
            properties: {
              artifact_id: event.id,
              ...('version' in event ? { version: event.version } : {}),
            },
          }),
        ),
      );
    },
  };
}

/** Events carry `by` on every variant, so the default actor is just that. */
export const actorFromEvent = (event: ArtifactEvent): string => event.by;
