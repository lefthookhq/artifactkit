/**
 * Reading the activity log over HTTP, shared by the API's own `/events` and the viewer's
 * `/cap/events` so the cursor, limit and long-poll rules are written once.
 */

import type { Deps } from '../application/artifacts.ts';

interface EventReader {
  since(input: { artifactId: string; after: unknown; limit?: unknown }): Promise<{ events: unknown[]; cursor: number }>;
  waitFor?(input: { artifactId: string; after: unknown; limit?: unknown; timeoutMs: number }): Promise<{ events: unknown[]; cursor: number }>;
}

export async function readActivity(deps: Deps, artifactId: string, params: URLSearchParams): Promise<{ events: unknown[]; cursor: number }> {
  const service = deps.events as EventReader;
  const after = params.get('after') ?? '0';
  const limit = params.get('limit') ?? undefined;
  const waitSeconds = Math.min(Math.max(Number(params.get('wait') ?? 0) || 0, 0), 25);
  return waitSeconds > 0 && service.waitFor
    ? service.waitFor({ artifactId, after, ...(limit ? { limit } : {}), timeoutMs: waitSeconds * 1000 })
    : service.since({ artifactId, after, ...(limit ? { limit } : {}) });
}
