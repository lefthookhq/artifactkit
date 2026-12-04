import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import { asArtifactId } from '../../domain/artifact/artifact.ts';
import type { AnalyticsStore } from '../../ports/index.ts';

export interface AudienceSummary { readonly views: number; readonly uniqueViewers: number }
export interface AudienceAnalytics {
  recordView: AnalyticsStore['recordView'];
  summaries(ids: readonly ArtifactId[]): Promise<Record<string, AudienceSummary>>;
}
export const POSTHOG_AUDIENCE_EVENT = 'artifact_audience_viewed';
/** Parameters are bound by PostHog, never interpolated into SQL. Count visits, not delivery attempts. */
export const POSTHOG_AUDIENCE_QUERY = `SELECT properties.artifact_id AS artifact_id,
 uniqExact(properties.visit_id) AS views, uniqExact(distinct_id) AS unique_viewers
 FROM events WHERE event = 'artifact_audience_viewed'
 AND properties.installation = {variables.installation}
 AND properties.artifact_id IN splitByChar(',', {variables.artifact_ids})
 GROUP BY artifact_id LIMIT 1000`;

export function createPosthogAudienceAnalytics(options: {
  projectToken: string;
  installation: string;
  captureHost?: string;
  apiHost?: string;
  projectId?: string;
  personalApiKey?: string;
  endpoint?: string;
  cacheMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): AudienceAnalytics {
  const request = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const timeout = options.timeoutMs ?? 2500;
  const cache = new Map<string, { expires: number; value: AudienceSummary }>();
  const origin = (host: string) => {
    const url = new URL(host);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/') throw new Error('PostHog hosts must be HTTPS origins');
    return url.origin;
  };
  const captureHost = origin(options.captureHost ?? 'https://us.i.posthog.com');
  const apiHost = origin(options.apiHost ?? 'https://us.posthog.com');
  return {
    async recordView(input) {
      // Stable UUID across transports/retries. Query-level visit deduplication also covers timestamp changes.
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${options.installation}/${input.artifactId}/${input.visitId}`)));
      hash[6] = (hash[6]! & 15) | 80; hash[8] = (hash[8]! & 63) | 128;
      const hex = Array.from(hash.slice(0, 16), n => n.toString(16).padStart(2, '0')).join('');
      const uuid = `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
      const response = await request(`${captureHost}/i/v0/e/`, {
        method: 'POST', signal: AbortSignal.timeout(timeout), redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: options.projectToken, uuid, event: POSTHOG_AUDIENCE_EVENT,
          distinct_id: input.viewerKey, timestamp: input.at,
          properties: { artifact_id: input.artifactId, visit_id: input.visitId, version: input.version,
            installation: options.installation, channel: 'share', $lib: 'artifactkit', $process_person_profile: false, $geoip_disable: true } }),
      });
      if (!response.ok) throw new Error(`PostHog capture failed (${response.status})`);
    },
    async summaries(ids) {
      const unique = [...new Set(ids)];
      if (!unique.length) return {};
      if (unique.length > 1000) throw new Error('At most 1000 artifact IDs per summary');
      unique.forEach(asArtifactId);
      // This request's answers live here, not in the bounded cache: inserting a new id can evict an
      // older one, including one this same request asked for.
      const answers = new Map<string, AudienceSummary>();
      const missing = unique.filter(id => {
        const hit = cache.get(id);
        if (hit && hit.expires > now()) { answers.set(id, hit.value); return false; }
        return true;
      });
      if (missing.length) {
        if (!options.projectId || !options.personalApiKey) throw new Error('PostHog summary credentials are not configured');
        const response = await request(`${apiHost}/api/projects/${encodeURIComponent(options.projectId)}/endpoints/${encodeURIComponent(options.endpoint ?? 'artifactkit-audience')}/run/`, {
          method: 'POST', signal: AbortSignal.timeout(timeout), redirect: 'error',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.personalApiKey}` },
          body: JSON.stringify({ variables: { installation: options.installation, artifact_ids: missing.join(',') } }),
        });
        if (!response.ok) throw new Error(`PostHog summaries failed (${response.status})`);
        const data = await response.json() as { results?: unknown; columns?: unknown; hasMore?: boolean; error?: unknown; query_status?: unknown };
        if (data.error || data.hasMore || !Array.isArray(data.results) || !Array.isArray(data.columns)) throw new Error('Incomplete PostHog summary response');
        const [idIndex, viewsIndex, viewersIndex] = ['artifact_id','views','unique_viewers'].map(name => (data.columns as unknown[]).indexOf(name));
        if ([idIndex,viewsIndex,viewersIndex].some(i => i === undefined || i < 0)) throw new Error('Unexpected PostHog summary columns');
        const values = new Map(missing.map(id => [id, { views: 0, uniqueViewers: 0 }]));
        for (const row of data.results) {
          if (!Array.isArray(row) || typeof row[idIndex!] !== 'string' || !values.has(row[idIndex!] as ArtifactId)) throw new Error('Unexpected PostHog summary row');
          if (![row[viewsIndex!], row[viewersIndex!]].every(n => typeof n === 'number' || (typeof n === 'string' && /^\d+$/.test(n)))) throw new Error('Invalid PostHog summary count');
          const views = Number(row[viewsIndex!]), uniqueViewers = Number(row[viewersIndex!]);
          if (![views,uniqueViewers].every(n => Number.isSafeInteger(n) && n >= 0) || uniqueViewers > views) throw new Error('Invalid PostHog summary count');
          values.set(row[idIndex!] as ArtifactId, { views, uniqueViewers });
        }
        // Bounded instance-local cache; never reuse an expired result as a current count.
        for (const [id, value] of values) {
          if (cache.size >= 1000 && !cache.has(id)) cache.delete(cache.keys().next().value!);
          cache.set(id, { value, expires: now() + (options.cacheMs ?? 60_000) });
          answers.set(id, value);
        }
      }
      return Object.fromEntries(unique.map(id => [id, answers.get(id)!]));
    },
  };
}
