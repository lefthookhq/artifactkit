/**
 * What a page may contain, in ONE place: the validator refuses a page that names anything else, and
 * the HTTP adapter builds its Content-Security-Policy from the same lists. What an author is told at
 * publish time is exactly what the browser enforces at view time.
 */

import { invalid } from '../errors.ts';

export interface Limits {
  readonly maxBytes: number;
  readonly maxTitleChars: number;
  readonly maxDescriptionChars: number;
  readonly maxEdits: number;
  readonly scriptHosts: readonly string[];
  readonly styleHosts: readonly string[];
  readonly fontHosts: readonly string[];
}

export const DEFAULT_LIMITS: Limits = {
  maxBytes: 512 * 1024,
  maxTitleChars: 120,
  maxDescriptionChars: 500,
  maxEdits: 64,
  scriptHosts: ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com'],
  styleHosts: ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com', 'fonts.googleapis.com'],
  fontHosts: ['fonts.gstatic.com', 'cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com'],
};

export interface PageReport {
  readonly bytes: number;
  /** Non-fatal observations an author should see (a remote image host that will be blocked, etc.). */
  readonly warnings: readonly string[];
}

const FULL_DOCUMENT = /<html[\s>]|<!doctype\s+html/i;
const SCRIPT_SRC = /<script[^>]+src\s*=\s*["']?([^"'\s>]+)/gi;
const STYLE_HREF = /<link[^>]+rel\s*=\s*["']?stylesheet["']?[^>]*href\s*=\s*["']?([^"'\s>]+)/gi;
const CSS_IMPORT = /@import\s+(?:url\()?["']?([^"')]+)/gi;
const IMG_SRC = /<img[^>]+src\s*=\s*["']?([^"'\s>]+)/gi;
const NETWORK_IN_SCRIPT = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/;
const EXTERNAL_FORM = /<form[^>]+action\s*=\s*["']?(?!["']?\s|#)[^"'>\s]+/i;

/**
 * Validates one page against the limits and returns its size. Throws `invalid` with a message an
 * agent can act on — that is the whole point of the validator: the CSP is the enforcement, this is
 * the courtesy that explains the refusal in words.
 */
export function validatePage(html: string, limits: Limits = DEFAULT_LIMITS): PageReport {
  if (typeof html !== 'string' || html.trim().length === 0) throw invalid('The page is empty');
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > limits.maxBytes) {
    throw invalid(
      `The page is ${Math.ceil(bytes / 1024)} KB; the limit is ${Math.floor(limits.maxBytes / 1024)} KB. ` +
        'Inline less, or load a library from an allowed CDN.',
      { bytes, maxBytes: limits.maxBytes },
    );
  }
  if (!FULL_DOCUMENT.test(html)) throw invalid('The page must be one complete HTML document (a doctype or <html>)');

  const warnings: string[] = [];
  assertHosts(html, SCRIPT_SRC, limits.scriptHosts, '<script src>', true);
  assertHosts(html, STYLE_HREF, limits.styleHosts, '<link rel=stylesheet>', true);
  assertHosts(html, CSS_IMPORT, limits.styleHosts, 'CSS @import', true);
  assertHosts(html, IMG_SRC, [], '<img src>', false);

  const scriptBodies = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? '');
  for (const body of scriptBodies) {
    const hit = NETWORK_IN_SCRIPT.exec(body);
    if (hit) {
      throw invalid(
        `The page calls ${hit[1]}(), and artifacts cannot make network calls: connect-src is 'none'. ` +
          'Everything the page shows has to ship inside the file.',
        { call: hit[1] },
      );
    }
  }
  if (EXTERNAL_FORM.test(html)) throw invalid('The page posts a form somewhere; form-action is none, so inline the handling');

  return { bytes, warnings };
}

function assertHosts(
  html: string,
  pattern: RegExp,
  allowed: readonly string[],
  what: string,
  httpsOnly: boolean,
): void {
  for (const match of html.matchAll(pattern)) {
    const raw = (match[1] ?? '').trim();
    if (raw === '') continue;
    if (raw.startsWith('data:') || raw.startsWith('blob:') || raw.startsWith('#') || raw.startsWith('/')) continue;
    if (!/^https?:\/\//i.test(raw)) continue; // relative: same document, nothing to fetch
    if (httpsOnly && !/^https:/i.test(raw)) throw invalid(`${what} must use https, got ${raw}`);
    const host = new URL(raw).hostname.toLowerCase();
    if (!allowed.includes(host)) {
      throw invalid(
        `${what} points at ${host}, which is not allowed. Allowed hosts: ${allowed.join(', ') || 'none'}. ` +
          'Images, audio and video must be inline (data:, blob:, inline SVG or <canvas>).',
        { host, what },
      );
    }
  }
}

/** The validator's own test for "is this a complete document", exported so a normalizer cannot drift from it. */
export const isCompleteDocument = (html: string): boolean => FULL_DOCUMENT.test(html);
