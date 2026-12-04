/**
 * Access levels, ordered. Every capability call is judged against the viewer's level and the
 * capability's declared minimum (ADR 0007), so the order lives in one place and nothing else
 * compares level strings.
 *
 *   view < interact < admin < owner
 *
 * `owner` is only the artifact's own owner. A grant can never produce it: someone the owner makes an
 * "editor" holds `admin`, which is the same distinction Claude's runtime draws.
 */

export const LEVELS = ['view', 'interact', 'admin', 'owner'] as const;
export type Level = (typeof LEVELS)[number];

export const isLevel = (value: unknown): value is Level => typeof value === 'string' && (LEVELS as readonly string[]).includes(value);

export const levelRank = (level: Level): number => LEVELS.indexOf(level);

/** Does `actual` meet `required`? */
export const atLeast = (actual: Level, required: Level): boolean => levelRank(actual) >= levelRank(required);

export const maxLevel = (levels: readonly Level[]): Level | null =>
  levels.reduce<Level | null>((best, next) => (best === null || levelRank(next) > levelRank(best) ? next : best), null);

/**
 * `as_level` on the agent tools: narrow, never raise. An owner testing what a contributor sees asks
 * for `interact`; asking for `owner` while holding `view` just yields `view`.
 */
export const narrowLevel = (actual: Level, requested: Level | undefined): Level =>
  requested !== undefined && levelRank(requested) < levelRank(actual) ? requested : actual;
