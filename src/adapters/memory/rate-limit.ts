/**
 * A fixed window, in one process. The gate's default rate limit (ADR 0004).
 *
 * Two properties matter and both are deliberate:
 *   - it is bounded: a key is a counter and a reset time, and the map is swept once it grows, so a
 *     script cannot turn the limiter itself into the memory leak;
 *   - it is honest: it counts per instance, so a multi-instance deployment gets `instances × limit`.
 *     A deployment that needs a real budget passes its own `RateLimiter` to the handler.
 */

import type { RateLimitDecision, RateLimiter } from '../../ports/index.ts';

export interface InProcessRateLimitOptions {
  /** Attempts allowed per key per window. */
  readonly limit: number;
  readonly windowMs: number;
  /** Sweep expired entries once the map holds this many keys. */
  readonly sweepAt?: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export function createInProcessRateLimit(options: InProcessRateLimitOptions): RateLimiter {
  const { limit, windowMs } = options;
  const sweepAt = options.sweepAt ?? 5_000;
  const buckets = new Map<string, Bucket>();

  const sweep = (nowMs: number): void => {
    for (const [key, bucket] of buckets) if (bucket.resetAt <= nowMs) buckets.delete(key);
  };

  return {
    check(key: string, nowMs: number): RateLimitDecision {
      if (buckets.size >= sweepAt) sweep(nowMs);
      const current = buckets.get(key);
      if (!current || current.resetAt <= nowMs) {
        buckets.set(key, { count: 1, resetAt: nowMs + windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }
      if (current.count >= limit) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - nowMs) / 1000)) };
      }
      current.count++;
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}
