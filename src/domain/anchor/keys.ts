/**
 * Anchor keys: find the elements an agent may pin a comment to, by reading the stored HTML of a version.
 *
 * An agent cannot see the browser's DOM, so it names a block by the `data-artifact-key` the page's author
 * gave it (docs/component-comments.md). Before a thread is written, the key is looked up here, because a
 * pin that points at nothing is worse than no comment. Reading is done with the same tag scanner the
 * serving path uses, so a key mentioned inside a comment, a `<script>` string or a `<textarea>` is not a key.
 *
 * Ids are computed exactly as the in-page bridge computes them (`commentAnchorId` in
 * `browser/component-bridge.ts`; a test holds the two together), so a thread opened here binds to the same
 * element a person would have picked.
 */

import { scanTags, type ScannedTag } from '../policy/html-scan.ts';

/** How many existing keys an `anchor_not_found` error lists. */
export const MAX_KEYS_IN_ERROR = 25;
/** The longest quote the comment routes accept as an anchor text. */
export const MAX_QUOTE_CHARS = 160;

export interface AnchorKey {
  readonly key: string;
  /** Lower-case tag name of the first element that carries the key. */
  readonly kind: string;
}

export interface ResolvedAnchor {
  readonly anchorId: string;
  readonly kind: string;
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]+));/g, (whole, dec: string, hex: string, name: string) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

/** Attributes of an opening tag, tokenised (not regex-matched) so a value that merely mentions one cannot spoof it. */
function attributesOf(tag: string, nameLength: number): Map<string, string> {
  const attributes = new Map<string, string>();
  let i = 1 + nameLength;
  const end = tag.length - 1; // the closing '>'
  while (i < end) {
    while (i < end && /[\s/]/.test(tag[i] as string)) i++;
    const nameStart = i;
    while (i < end && !/[\s/=>]/.test(tag[i] as string)) i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    while (i < end && /\s/.test(tag[i] as string)) i++;
    let value = '';
    if (tag[i] === '=') {
      i++;
      while (i < end && /\s/.test(tag[i] as string)) i++;
      const quote = tag[i];
      if (quote === '"' || quote === "'") {
        const close = tag.indexOf(quote, i + 1);
        value = tag.slice(i + 1, close === -1 ? end : close);
        i = close === -1 ? end : close + 1;
      } else {
        const valueStart = i;
        while (i < end && !/\s/.test(tag[i] as string)) i++;
        value = tag.slice(valueStart, i);
      }
    }
    if (name && !attributes.has(name)) attributes.set(name, decodeEntities(value));
  }
  return attributes;
}

function openTags(html: string): { tag: ScannedTag; attributes: () => Map<string, string> }[] {
  return scanTags(html)
    .filter((tag) => !tag.closing && tag.name !== '!doctype')
    .map((tag) => ({ tag, attributes: () => attributesOf(html.slice(tag.start, tag.end), tag.name.length) }));
}

/** Every distinct `data-artifact-key` in document order, each with the tag that first carries it. */
export function extractAnchorKeys(html: string): AnchorKey[] {
  const seen = new Map<string, AnchorKey>();
  for (const { tag, attributes } of openTags(html)) {
    const key = attributes().get('data-artifact-key');
    if (key !== undefined && key.trim() !== '' && !seen.has(key)) seen.set(key, { key, kind: tag.name });
  }
  return [...seen.values()];
}

/** The id the in-page bridge gives the first element of `kind` carrying `key`. */
export function anchorIdForKey(kind: string, key: string): string {
  return `${kind}:key:${encodeURIComponent(key).slice(0, 200)}:1`;
}

/** Must stay identical to `commentAnchorId` in `browser/component-bridge.ts` (tests/anchor-keys.test.ts). */
export function contentAnchorId(kind: string, text: string, ordinal: number): string {
  let hash = 5381;
  for (const ch of text.slice(0, 80)) hash = ((hash << 5) + hash + ch.charCodeAt(0)) | 0;
  return `${kind}:${(hash >>> 0).toString(36)}:${ordinal}`;
}

const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();

/** Elements whose text is their own and which the bridge discovers by default. */
const TEXT_BLOCKS: ReadonlySet<string> = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'blockquote', 'pre']);
/** Tags whose start implicitly closes an open `p` or `li`, so text never runs on into the next item. */
const SAME_BLOCK_STARTS: ReadonlySet<string> = new Set(['p', 'li']);

/**
 * Find the first text block whose visible text contains `quote` (whitespace and case ignored), and return the id the bridge would give it.
 * Best effort: it covers headings, paragraphs, list items, quotes and preformatted blocks. Returns `null` when
 * no block matches, which the caller reports instead of pretending the pin will bind.
 */
export function findQuoteAnchor(html: string, quote: string): ResolvedAnchor | null {
  const wanted = normalize(quote).toLowerCase();
  if (wanted === '') return null;
  const tags = scanTags(html);
  const seen = new Map<string, number>();
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i] as ScannedTag;
    if (tag.closing || !TEXT_BLOCKS.has(tag.name)) continue;
    let stop = html.length;
    for (let j = i + 1; j < tags.length; j++) {
      const next = tags[j] as ScannedTag;
      if ((next.closing && next.name === tag.name) || (!next.closing && next.name === tag.name && SAME_BLOCK_STARTS.has(tag.name))) {
        stop = next.start;
        break;
      }
    }
    const text = normalize(decodeEntities(html.slice(tag.end, stop).replace(/<[^>]*>/g, ''))).slice(0, 500);
    if (text === '') continue;
    const base = contentAnchorId(tag.name, text, 0);
    const ordinal = (seen.get(base) ?? 0) + 1;
    seen.set(base, ordinal);
    if (text.toLowerCase().includes(wanted)) return { anchorId: contentAnchorId(tag.name, text, ordinal), kind: tag.name };
  }
  return null;
}
