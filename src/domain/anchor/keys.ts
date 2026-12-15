/**
 * Anchor keys: find the elements an agent may pin a comment to, by reading the stored HTML of a version.
 *
 * An agent cannot see the browser's DOM, so it names a block by the `data-artifact-key` the page's author
 * gave it (docs/component-comments.md). Before a thread is written, the key is looked up here, because a
 * pin that points at nothing is worse than no comment. Reading is done with the same tag scanner the
 * serving path uses, so a key mentioned inside a comment, a `<script>` string or a `<textarea>` is not a key.
 *
 * Ids are the ones the STOCK picker reports (`browser/comment-picker.ts`, injected by `comments: true` and bound by
 * `mountCommentViewer`): `<tag>:<fnv(label)>:<ordinal>` over every visible element, label = aria-label/alt or the
 * element's visible text. The picker never reads `data-artifact-key`, so a key is only a way to NAME a block; the
 * thread is stored under the id the picker will report for that block. Layout is not available here, so visibility is
 * approximated from markup (hidden, aria-hidden, inline display/visibility, content-less wrappers); `tests/anchor-parity`
 * runs the real picker over the same HTML. The separate artifact-side bridge (`component-bridge.ts`) uses another id
 * scheme; threads written here reach it through rebinding by text, because every anchor carries its label as anchorText.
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
  /** The picker's label for the element (at most 160 characters), stored as the thread's anchor text. */
  readonly text: string;
}

export interface PickerAnchor extends ResolvedAnchor {
  /** The element's `data-artifact-key`, when it has one. */
  readonly key: string | null;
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

// ── The stock picker's anchors, reproduced from markup ────────────────────────

interface Node_ {
  readonly name: string;
  readonly attrs: Map<string, string>;
  readonly parent: Node_ | null;
  readonly content: (string | Node_)[];
  /** Hidden by attribute, or inside something that is. */
  readonly hidden: boolean;
  /** Text under this element is ignored by the picker's label walker. */
  readonly textBlocked: boolean;
  /** The element's own inline `display:none`: the picker skips text whose DIRECT parent computes to none (not inherited). */
  readonly displayNone: boolean;
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const NOT_USABLE = new Set(['html', 'body', 'script', 'style', 'head', 'meta', 'link', 'template', 'noscript', 'option', 'br', 'iframe', 'title']);
const TEXT_BLOCKERS = new Set(['script', 'style', 'textarea', 'select', 'input']);
/** Elements with a box even when they hold no text, so the picker lists them under their tag-name label. */
const REPLACED = new Set(['img', 'svg', 'canvas', 'video', 'audio', 'hr', 'input', 'textarea', 'select', 'object', 'embed', 'picture']);
const BLOCKS_CLOSING_P = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul', 'figure']);

function buildTree(html: string): Node_[] {
  const tags = scanTags(html);
  const all: Node_[] = [];
  const root: Node_ = { name: '#root', attrs: new Map(), parent: null, content: [], hidden: false, textBlocked: false, displayNone: false };
  let top = root;
  const stack: Node_[] = [root];
  let cursor = 0;
  let inHead = false;
  const addText = (to: number) => {
    const raw = html.slice(cursor, to);
    cursor = to;
    if (inHead || TEXT_BLOCKERS.has(top.name) || top.name === 'title') return;
    const text = decodeEntities(raw.replace(/<!--[\s\S]*?-->/g, '').replace(/<[!?][^>]*>/g, ''));
    if (text !== '') top.content.push(text);
  };
  const popTo = (name: string) => {
    for (let i = stack.length - 1; i > 0; i--) if ((stack[i] as Node_).name === name) { stack.length = i; top = stack[i - 1] as Node_; return true; }
    return false;
  };
  const implicitClose = (name: string) => {
    const closeTop = (names: string[]) => { while (names.includes(top.name)) { stack.pop(); top = stack[stack.length - 1] as Node_; } };
    if (BLOCKS_CLOSING_P.has(name)) closeTop(['p']);
    if (name === 'li') { const li = stack.findLastIndex((n) => n.name === 'li'); const list = stack.findLastIndex((n) => n.name === 'ul' || n.name === 'ol'); if (li > list && li > 0) { stack.length = li; top = stack[li - 1] as Node_; } }
    if (name === 'td' || name === 'th') closeTop(['td', 'th']);
    if (name === 'tr') closeTop(['td', 'th', 'tr']);
    if (name === 'dt' || name === 'dd') closeTop(['dt', 'dd']);
    if (name === 'option') closeTop(['option']);
  };
  for (const tag of tags) {
    addText(tag.start);
    cursor = tag.end;
    if (tag.name === '!doctype') continue;
    if (tag.closing) {
      if (tag.name === 'head') inHead = false;
      if (tag.name === 'table') popTo('tbody');
      if (!VOID.has(tag.name)) popTo(tag.name);
      continue;
    }
    if (tag.name === 'head') { inHead = true; continue; }
    if (tag.name === 'html') continue;
    if (inHead) continue;
    implicitClose(tag.name);
    if (tag.name === 'tr' && top.name === 'table') {
      // The HTML parser puts rows in an implicit <tbody>; the picker sees that element, so it must be counted.
      const body: Node_ = { name: 'tbody', attrs: new Map(), parent: top, content: [], hidden: top.hidden, textBlocked: top.textBlocked, displayNone: false };
      top.content.push(body); all.push(body); stack.push(body); top = body;
    }
    const source = html.slice(tag.start, tag.end);
    const attrs = attributesOf(source, tag.name.length);
    const style = (attrs.get('style') ?? '').toLowerCase();
    const own = attrs.has('hidden') || attrs.get('aria-hidden') === 'true' || /display\s*:\s*none/.test(style) || /visibility\s*:\s*hidden/.test(style) ||
      attrs.get('type') === 'hidden' || attrs.get('type') === 'password' || tag.name === 'template' || tag.name === 'noscript';
    const node: Node_ = {
      name: tag.name, attrs, parent: top, content: [],
      hidden: top.hidden || own,
      displayNone: /display\s*:\s*none/.test(style),
      textBlocked: top.textBlocked || /visibility\s*:\s*hidden/.test(style) || TEXT_BLOCKERS.has(tag.name) || attrs.has('contenteditable') || attrs.has('hidden') || attrs.get('aria-hidden') === 'true',
    };
    top.content.push(node);
    all.push(node);
    if (!VOID.has(tag.name) && !source.endsWith('/>')) { stack.push(node); top = node; }
  }
  addText(html.length);
  return all;
}

const squash = (value: string) => value.replace(/\s+/g, ' ').trim();

function labelOf(node: Node_): string {
  const named = node.attrs.get('aria-label') || node.attrs.get('alt');
  if (named) return squash(named).slice(0, 160);
  if (node.name === 'input' || node.name === 'textarea' || node.name === 'select' || node.attrs.has('contenteditable')) return node.name;
  let text = '';
  const walk = (n: Node_) => {
    for (const part of n.content) {
      if (text.length >= 320) return;
      if (typeof part === 'string') { if (!n.textBlocked && !n.displayNone) text += ' ' + part; }
      else walk(part);
    }
  };
  walk(node);
  return squash(text).slice(0, 160) || node.name;
}

/** The picker's hash (FNV-1a over UTF-16 units), so ids match what it reports. */
function pickerHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

/** Every anchor the stock picker would report for this page, in document order, with its `data-artifact-key`. */
export function pickerAnchors(html: string): (PickerAnchor & { readonly node: object })[] {
  return scanAnchors(buildTree(html));
}

function scanAnchors(tree: Node_[]): (PickerAnchor & { readonly node: object })[] {
  const counts = new Map<string, number>();
  const out: (PickerAnchor & { readonly node: object })[] = [];
  for (const node of tree) {
    if (out.length >= 1500) break;
    if (NOT_USABLE.has(node.name) || node.hidden) continue;
    const text = labelOf(node);
    // A wrapper with nothing visible in it has no box, so the picker never lists it.
    if (text === node.name && !REPLACED.has(node.name)) continue;
    const base = `${node.name}:${pickerHash(text.slice(0, 80))}`;
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    const key = node.attrs.get('data-artifact-key');
    out.push({ anchorId: `${base}:${n}`, kind: node.name, text, key: key === undefined || key.trim() === '' ? null : key, node });
  }
  return out;
}

/**
 * The id the stock picker gives the element carrying `key`. A key on a wrapper with nothing visible of its own
 * resolves to its first visible descendant; with none at all it resolves to `null`.
 */
export function resolveKeyAnchor(html: string, key: string): ResolvedAnchor | null {
  const tree = buildTree(html);
  const anchors = scanAnchors(tree);
  const direct = anchors.find((a) => a.key === key);
  if (direct) return { anchorId: direct.anchorId, kind: direct.kind, text: direct.text };
  const keyed = tree.find((n) => n.attrs.get('data-artifact-key') === key);
  if (!keyed) return null;
  const within = (n: Node_): boolean => { for (let p: Node_ | null = n; p; p = p.parent) if (p === keyed) return true; return false; };
  const inner = anchors.find((a) => within(a.node as Node_));
  return inner ? { anchorId: inner.anchorId, kind: inner.kind, text: inner.text } : null;
}

/**
 * The innermost visible element whose picker label contains `quote` (whitespace and case ignored): the block a person
 * would have clicked. Returns `null` when none does, which the caller reports instead of pretending the pin will bind.
 */
export function findQuoteAnchor(html: string, quote: string): ResolvedAnchor | null {
  const wanted = squash(quote).toLowerCase();
  if (wanted === '') return null;
  const anchors = pickerAnchors(html);
  const matches = anchors.filter((a) => a.text.toLowerCase().includes(wanted));
  const ancestors = (n: Node_) => { const set = new Set<Node_>(); for (let p = n.parent; p; p = p.parent) set.add(p); return set; };
  const inner = matches.find((m) => !matches.some((o) => o !== m && ancestors(o.node as Node_).has(m.node as Node_)));
  return inner ? { anchorId: inner.anchorId, kind: inner.kind, text: inner.text } : null;
}
