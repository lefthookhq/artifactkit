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

/**
 * Reduced text is matched in windows this size. A pathological pattern can still burn a window, but
 * the window is bounded, so its cost no longer grows with the document.
 */
const REGEX_CHUNK = 4096;

/** `\1` and `\k<name>` make a pattern's cost depend on the input rather than on its own length. */
function hasBackreference(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] !== '\\') continue;
    const next = pattern[i + 1];
    if (next === undefined) break;
    if (next >= '1' && next <= '9') return true;
    if (next === 'k' && pattern[i + 2] === '<') return true;
    i += 1; // the escaped character is not itself a backslash
  }
  return false;
}

/**
 * The shape that backtracks exponentially is a repetition inside another repetition: `(a+)+`,
 * `(\w*)*`, `(a{1,}){1,}`. A single repetition is fine, so only a quantified group whose body
 * already repeats is refused.
 */
function hasNestedQuantifier(pattern: string): boolean {
  const repeats: boolean[] = [];
  let escaped = false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      repeats.push(false);
      // Skip a group header (`?:`, `?=`, `?!`, `?<=`, `?<!`, `?<name>`) so its punctuation is
      // never mistaken for a quantifier.
      if (pattern[i + 1] === '?') {
        const at = i + 2;
        const kind = pattern[at];
        if (kind === ':' || kind === '=' || kind === '!') i = at;
        else if (kind === '<') {
          if (pattern[at + 1] === '=' || pattern[at + 1] === '!') i = at + 1;
          else {
            const close = pattern.indexOf('>', at + 1);
            if (close !== -1) i = close;
          }
        }
      }
      continue;
    }
    if (ch === ')') {
      const bodyRepeats = repeats.pop() ?? false;
      const quantifier = pattern[i + 1];
      // `?` is optional, not repetition, so `(a+)?` is allowed; `*`, `+` and `{` repeat.
      const quantified = quantifier === '*' || quantifier === '+' || quantifier === '{';
      if (bodyRepeats && quantified) return true;
      if (quantified) {
        i += 1;
        if (quantifier === '{') {
          const close = pattern.indexOf('}', i);
          if (close !== -1) i = close;
        }
        if (repeats.length > 0) repeats[repeats.length - 1] = true;
      }
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      if (repeats.length > 0) repeats[repeats.length - 1] = true;
      if (ch === '{') {
        const close = pattern.indexOf('}', i);
        if (close !== -1) i = close;
      }
    }
  }
  return false;
}

/** Opt-in matcher. Compiled once, never stateful (`g` would carry `lastIndex` between versions). */
function regexMatcher(query: string): Matcher {
  if (hasBackreference(query)) {
    throw invalid(
      'Backreferences (\\1, \\k<name>) are not supported in regex mode: their cost depends on the input, ' +
        'not the pattern. Use a literal, or leave mode as "text" (the default).',
      { mode: 'regex' },
    );
  }
  if (hasNestedQuantifier(query)) {
    throw invalid(
      'That pattern nests a repetition inside a repetition (like (a+)+), which can take exponential time. ' +
        'Simplify it, or leave mode as "text" (the default).',
      { mode: 'regex' },
    );
  }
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
  // A pattern that matches "" matches every version, which is a full-corpus dump, not a search.
  if (pattern.test('')) {
    throw invalid(
      'That pattern matches empty text, so it would match every version. Match some actual text ' +
        '(for example "March"), or leave mode as "text" (the default).',
      { mode: 'regex' },
    );
  }
  return {
    find(text) {
      for (let offset = 0; offset < text.length; offset += REGEX_CHUNK) {
        const window = text.slice(offset, offset + REGEX_CHUNK);
        const match = pattern.exec(window);
        if (match !== null) return { index: offset + match.index, length: match[0].length };
      }
      return null;
    },
  };
}

/**
 * HTML to the words a reader sees, in one left-to-right pass:
 * comments, then the elements whose contents are code or metadata (`script`, `style`, `template`,
 * `noscript`, `svg`, `head` — the page title is already artifact metadata), then any surviving tag
 * and its attributes, then the entities the kernel's own pages use.
 *
 * The pass is index-based rather than a chain of regexes so it is linear in the input: a tag ends at
 * the first `>` that is not inside a quoted attribute value, and a `<` with no `>` after it costs the
 * remaining scan once. Contents of a raw element run to their matching close tag, or to end-of-input
 * when the element is never closed.
 */
export function reduceHtml(html: string): string {
  const length = html.length;
  // A length-preserving ASCII lower case, so close-tag lookups are case-insensitive and keep indices.
  const lower = html.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  const out: string[] = [];
  let cursor = 0;
  let textStart = 0;

  while (cursor < length) {
    const open = html.indexOf('<', cursor);
    if (open === -1) break;
    if (open > textStart) out.push(html.slice(textStart, open));

    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      if (close === -1) {
        // An unterminated comment is not prose; it swallows the rest of the document.
        textStart = length;
        cursor = length;
        break;
      }
      out.push(' ');
      cursor = close + 3;
      textStart = cursor;
      continue;
    }

    const tag = scanTag(html, open);
    if (tag === null) {
      // No '>' anywhere after this '<' (honouring quotes), so nothing after it can be a tag. Keep the
      // remainder as text and stop: charging this scan to the rest of the input only once is what
      // keeps '<'.repeat(n) linear instead of quadratic.
      textStart = open;
      break;
    }

    out.push(' ');
    if (!tag.closing && !tag.selfClosing && RAW_TEXT.has(tag.name)) {
      const close = findCloseTag(lower, tag.end, tag.name);
      if (close === -1) {
        // An unclosed script/style/svg/noscript/head runs to the end of the document.
        textStart = length;
        cursor = length;
        break;
      }
      cursor = close;
      textStart = close;
      continue;
    }
    cursor = tag.end;
    textStart = tag.end;
    out.push(' ');
  }

  if (textStart < length) out.push(html.slice(textStart));

  const decoded = out
    .join('')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (whole, name: string) => decodeEntity(whole, name));
  // Decoding happens once, after tag removal, so an escaped `&amp;lt;` stays `&lt;` and is never
  // re-read as a tag. Angle brackets that survived (or were decoded from `&lt;`) are re-escaped so
  // the snippet can never carry markup characters: it is prose, not HTML.
  return decoded
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Elements whose contents are not prose: the reader never sees them as text. */
const RAW_TEXT = new Set(['script', 'style', 'template', 'noscript', 'svg', 'head']);

interface TagScan {
  /** Index just past the tag's closing `>`. */
  readonly end: number;
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
}

/**
 * Scan one tag from its `<`. The end is the first `>` that is not inside a quoted attribute value,
 * so `<div title="a > b">` ends at the real closing bracket, not at the one in the title.
 * Returns null when the input ends before the tag closes.
 */
function scanTag(html: string, start: number): TagScan | null {
  let i = start + 1;
  const closing = html[i] === '/';
  if (closing) i += 1;
  const nameStart = i;
  while (i < html.length && isNameChar(html[i]!)) i += 1;
  const name = html.slice(nameStart, i).toLowerCase();

  let quote: string | null = null;
  let lastSignificant = '';
  while (i < html.length) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return { end: i + 1, name, closing, selfClosing: !closing && lastSignificant === '/' };
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      lastSignificant = ch;
    }
    i += 1;
  }
  return null;
}

function isNameChar(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === ':' || ch === '-' || ch === '_';
}

/** Index just past the matching `</name …>`, or -1 when the element is never closed. */
function findCloseTag(lower: string, from: number, name: string): number {
  const needle = `</${name}`;
  let at = lower.indexOf(needle, from);
  while (at !== -1) {
    const after = lower[at + needle.length];
    if (after === '>' || after === '/' || after === ' ' || after === '\t' || after === '\n' || after === '\r') {
      const close = lower.indexOf('>', at + needle.length);
      return close === -1 ? -1 : close + 1;
    }
    at = lower.indexOf(needle, at + 1);
  }
  return -1;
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

/** Up to `snippetChars` characters around the hit, with an ellipsis only when text was cut. */
function snippetOf(text: string, hit: Hit): string {
  const max = SEARCH_BOUNDS.snippetChars;
  const lead = Math.min(60, Math.floor(max / 2));
  let start = Math.max(0, hit.index - lead);
  let end = Math.min(text.length, start + max);
  start = Math.max(0, end - max);

  const left = start > 0;
  let right = end < text.length;
  // Ellipses count against the bound, so a snippet is never wider than snippetChars — even when the
  // match itself is longer than the whole excerpt.
  let budget = max - (left ? 1 : 0) - (right ? 1 : 0);
  let body = text.slice(start, end);
  if (body.length > budget) {
    body = body.slice(0, budget);
    if (!right) {
      right = true;
      budget = max - (left ? 1 : 0) - 1;
      body = body.slice(0, Math.max(0, budget));
    }
  }
  body = body.trim();
  return `${left ? '…' : ''}${body}${right ? '…' : ''}`;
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
      if (html === null) {
        // A version with a missing body was still attempted, so it counts against the bound and is
        // reported: `scanned.versions` must never under-report the walk.
        versions += 1;
        continue;
      }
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
