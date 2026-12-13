/**
 * Search across every version of an owner's artifacts — the versions people thought they had lost.
 *
 * Metadata listings are small; bodies are not. So this walks the store lazily, newest version first,
 * reduces each page to the text a reader actually sees, and stops the moment a bound is reached. It
 * never ranks: a version matches when every term appears in it, and that is the whole contract. Regex
 * is an explicit opt-in for people who want it, with the pattern length capped — a pathological
 * pattern can still be slow, which is why the bytes scanned are capped too.
 *
 * No embeddings: vector search needs an API key, and a stranger must be able to clone this kernel and
 * run a real example with no account and no secrets.
 */

import { asArtifactId, bodyKey, type ArtifactMeta } from '../domain/artifact/artifact.ts';
import { forbidden, invalid, notFound } from '../domain/errors.ts';
import type { Deps } from './artifacts.ts';

/** Every bound a search may not cross; `truncated` says when one stopped the walk. */
export const SEARCH_BOUNDS = {
  /** Characters of query, in either mode (a regex is a query too). */
  maxQueryChars: 200,
  maxArtifacts: 50,
  maxVersions: 200,
  /** UTF-8 bytes of HTML reduced, not bytes returned. */
  maxBytes: 4 * 1024 * 1024,
  maxMatches: 50,
  /** Target length of the excerpt around the match; long matches are not cut. */
  snippetChars: 160,
} as const;

export type SearchMode = 'text' | 'regex';

export interface SearchInput {
  readonly owner: string;
  readonly query: string;
  /** Narrow the walk to one artifact. Another owner's id is refused, an unknown one is not found. */
  readonly artifactId?: string;
  /** `text` (default): every whitespace-separated term must appear, case-insensitively. */
  readonly mode?: SearchMode;
  /** Matches to return, 1..50 (default 50). A smaller value stops the walk and reports `truncated`. */
  readonly limit?: number;
}

export interface VersionMatch {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly createdAt: string;
  /** Plain text around the first match. Never HTML, never script or style content. */
  readonly snippet: string;
}

export interface SearchResult {
  readonly matches: readonly VersionMatch[];
  readonly scanned: {
    readonly artifacts: number;
    readonly versions: number;
    readonly truncated: boolean;
  };
}

interface Hit {
  readonly index: number;
  readonly length: number;
}

interface Matcher {
  find(text: string): Hit | null;
}

/**
 * The default matcher. Split on whitespace, require every term, ignore case. `index` is where the
 * earliest term starts, so the snippet always shows the part of the page that matched first.
 */
function textMatcher(query: string): Matcher {
  const terms = query.split(/\s+/).filter((term) => term.length > 0).map((term) => term.toLowerCase());
  return {
    find(text) {
      const haystack = text.toLowerCase();
      let first = -1;
      let length = 0;
      for (const term of terms) {
        const at = haystack.indexOf(term);
        if (at === -1) return null;
        if (first === -1 || at < first) {
          first = at;
          length = term.length;
        }
      }
      return first === -1 ? null : { index: first, length };
    },
  };
}

/** Opt-in matcher. Compiled once, never stateful (`g` would carry `lastIndex` between versions). */
function regexMatcher(query: string): Matcher {
  let pattern: RegExp;
  try {
    pattern = new RegExp(query, 'i');
  } catch (error) {
    throw invalid(
      `That pattern does not compile as a regular expression: ${error instanceof Error ? error.message : String(error)}. ` +
        'Escape special characters, or leave mode as "text" (the default).',
      { mode: 'regex' },
    );
  }
  return {
    find(text) {
      const match = pattern.exec(text);
      return match === null ? null : { index: match.index, length: match[0].length };
    },
  };
}

/**
 * HTML to the words a reader sees, without a dependency:
 * comments, then the elements whose contents are code or metadata (`script`, `style`, `template`,
 * `noscript`, `svg`, `head` — the page title is already artifact metadata), then any surviving tag
 * and its attributes, then the entities the kernel's own pages use. One decode pass, so `&amp;lt;`
 * stays `&lt;` as text instead of becoming a tag-like `<`.
 */
export function reduceHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|template|noscript|svg|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    // An unclosed style/script block runs to the end of the document; it is not prose either.
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*$/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (whole, name: string) => decodeEntity(whole, name))
    .replace(/\s+/g, ' ')
    .trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntity(whole: string, name: string): string {
  const named = NAMED_ENTITIES[name.toLowerCase()];
  if (named !== undefined) return named;
  if (name.startsWith('#')) {
    const code = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
  }
  // Unknown entity: keep it verbatim rather than swallowing text.
  return whole;
}

const encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function utf8Bytes(text: string): number {
  // The kernel runs on Node, Workers and browsers; TextEncoder is in all three, the fallback is parity.
  return encoder === null ? text.length : encoder.encode(text).byteLength;
}

/** ~160 characters around the hit, with a leading/trailing ellipsis only when text was cut. */
function snippetOf(text: string, hit: Hit): string {
  const lead = 60;
  const width = Math.max(SEARCH_BOUNDS.snippetChars, hit.length + lead);
  let start = Math.max(0, hit.index - lead);
  const end = Math.min(text.length, start + width);
  start = Math.max(0, end - width);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

/**
 * Walk the owner's artifacts and versions, newest first, within every bound. One match per version:
 * the question is "which versions have this", and repeating a term ten times in one page answers it
 * ten times. A missing body is skipped — a search is a read across many pages, not a fetch of one.
 */
export async function searchVersions(deps: Pick<Deps, 'store' | 'bodies'>, input: SearchInput): Promise<SearchResult> {
  const query = validateQuery(input.query);
  const mode = input.mode ?? 'text';
  if (mode !== 'text' && mode !== 'regex') throw invalid('mode is "text" or "regex"', { mode: input.mode });
  const limit = input.limit === undefined ? SEARCH_BOUNDS.maxMatches : validateLimit(input.limit);
  const matcher = mode === 'regex' ? regexMatcher(query) : textMatcher(query);

  const candidates = await candidatesFor(deps, input);
  let truncated = candidates.truncated;

  const matches: VersionMatch[] = [];
  let artifacts = 0;
  let versions = 0;
  let bytes = 0;

  walk: for (const meta of candidates.metas) {
    artifacts += 1;
    // Newest first: a search for text is usually "where did I last write this".
    const ordered = [...meta.versions].sort((a, b) => b.version - a.version);
    for (const entry of ordered) {
      if (versions >= SEARCH_BOUNDS.maxVersions) {
        truncated = true;
        break walk;
      }
      const html = await deps.bodies.get(bodyKey(meta.id, entry.version));
      if (html === null) continue;
      const size = utf8Bytes(html);
      if (bytes + size > SEARCH_BOUNDS.maxBytes) {
        truncated = true;
        break walk;
      }
      bytes += size;
      versions += 1;
      const text = reduceHtml(html);
      const hit = matcher.find(text);
      if (hit === null) continue;
      if (matches.length >= limit) {
        // There is another match; a bound, not the store, stopped the answer.
        truncated = true;
        break walk;
      }
      matches.push({
        artifactId: meta.id,
        title: meta.title,
        version: entry.version,
        createdAt: entry.createdAt,
        snippet: snippetOf(text, hit),
      });
    }
  }

  return { matches, scanned: { artifacts, versions, truncated } };
}

function validateQuery(query: unknown): string {
  if (typeof query !== 'string') throw invalid('query must be a string');
  const trimmed = query.trim();
  if (trimmed.length === 0) throw invalid('query is required; pass the text to look for');
  if (trimmed.length > SEARCH_BOUNDS.maxQueryChars) {
    throw invalid(`query is too long (max ${SEARCH_BOUNDS.maxQueryChars} characters)`, {
      maxQueryChars: SEARCH_BOUNDS.maxQueryChars,
    });
  }
  return trimmed;
}

function validateLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) throw invalid('limit must be a positive integer');
  return Math.min(limit, SEARCH_BOUNDS.maxMatches);
}

/**
 * Either one named artifact or the owner's listing. The listing asks for one more than the bound so
 * "there were more artifacts" is a fact, not a guess.
 */
async function candidatesFor(
  deps: Pick<Deps, 'store' | 'bodies'>,
  input: SearchInput,
): Promise<{ metas: readonly ArtifactMeta[]; truncated: boolean }> {
  if (input.artifactId !== undefined) {
    const id = asArtifactId(input.artifactId);
    const meta = await deps.store.get(id);
    if (meta === null) throw notFound('No such artifact', { id });
    if (meta.owner !== input.owner) throw forbidden('That artifact belongs to someone else');
    return { metas: [meta], truncated: false };
  }
  const listed = await deps.store.list(input.owner, { limit: SEARCH_BOUNDS.maxArtifacts + 1 });
  return {
    metas: listed.slice(0, SEARCH_BOUNDS.maxArtifacts),
    truncated: listed.length > SEARCH_BOUNDS.maxArtifacts,
  };
}
