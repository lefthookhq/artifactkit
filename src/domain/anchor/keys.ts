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

/**
 * HTML character references, as a browser's textContent would show them. Not the whole HTML5 table (2,231 names): the
 * five markup entities, all of Latin-1 (U+00A0-U+00FF), and the punctuation, arrows, math and Greek names that pages
 * actually use. Names are case-sensitive. An unknown name stays literal, as in a browser. Numeric forms follow the
 * parser's rules (windows-1252 remap for 128-159, U+FFFD for 0, surrogates and out-of-range). The legacy forms with no
 * trailing semicolon (`&copy` before text) are not decoded; the label would differ for those pages.
 */
const LATIN1 = ('nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml').split(' ');
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", AMP: '&', LT: '<', GT: '>', QUOT: '"', COPY: '\u00a9', REG: '\u00ae',
  ...Object.fromEntries(LATIN1.map((name, i) => [name, String.fromCharCode(160 + i)])),
  ...Object.fromEntries(Object.entries({
    OElig: 0x152, oelig: 0x153, Scaron: 0x160, scaron: 0x161, Yuml: 0x178, fnof: 0x192, circ: 0x2c6, tilde: 0x2dc,
    ensp: 0x2002, emsp: 0x2003, thinsp: 0x2009, zwnj: 0x200c, zwj: 0x200d, lrm: 0x200e, rlm: 0x200f,
    ndash: 0x2013, mdash: 0x2014, lsquo: 0x2018, rsquo: 0x2019, sbquo: 0x201a, ldquo: 0x201c, rdquo: 0x201d, bdquo: 0x201e,
    dagger: 0x2020, Dagger: 0x2021, bull: 0x2022, hellip: 0x2026, permil: 0x2030, prime: 0x2032, Prime: 0x2033,
    lsaquo: 0x2039, rsaquo: 0x203a, oline: 0x203e, frasl: 0x2044, euro: 0x20ac, trade: 0x2122,
    larr: 0x2190, uarr: 0x2191, rarr: 0x2192, darr: 0x2193, harr: 0x2194, lArr: 0x21d0, uArr: 0x21d1, rArr: 0x21d2, dArr: 0x21d3, hArr: 0x21d4,
    forall: 0x2200, part: 0x2202, exist: 0x2203, empty: 0x2205, nabla: 0x2207, isin: 0x2208, notin: 0x2209, ni: 0x220b,
    prod: 0x220f, sum: 0x2211, minus: 0x2212, lowast: 0x2217, radic: 0x221a, prop: 0x221d, infin: 0x221e, ang: 0x2220,
    and: 0x2227, or: 0x2228, cap: 0x2229, cup: 0x222a, int: 0x222b, there4: 0x2234, sim: 0x223c, cong: 0x2245, asymp: 0x2248,
    ne: 0x2260, equiv: 0x2261, le: 0x2264, ge: 0x2265, sub: 0x2282, sup: 0x2283, nsub: 0x2284, sube: 0x2286, supe: 0x2287,
    oplus: 0x2295, otimes: 0x2297, perp: 0x22a5, sdot: 0x22c5, lceil: 0x2308, rceil: 0x2309, lfloor: 0x230a, rfloor: 0x230b,
    loz: 0x25ca, spades: 0x2660, clubs: 0x2663, hearts: 0x2665, diams: 0x2666, check: 0x2713,
    Alpha: 0x391, Beta: 0x392, Gamma: 0x393, Delta: 0x394, Epsilon: 0x395, Zeta: 0x396, Eta: 0x397, Theta: 0x398, Iota: 0x399, Kappa: 0x39a,
    Lambda: 0x39b, Mu: 0x39c, Nu: 0x39d, Xi: 0x39e, Omicron: 0x39f, Pi: 0x3a0, Rho: 0x3a1, Sigma: 0x3a3, Tau: 0x3a4, Upsilon: 0x3a5,
    Phi: 0x3a6, Chi: 0x3a7, Psi: 0x3a8, Omega: 0x3a9, alpha: 0x3b1, beta: 0x3b2, gamma: 0x3b3, delta: 0x3b4, epsilon: 0x3b5, zeta: 0x3b6,
    eta: 0x3b7, theta: 0x3b8, iota: 0x3b9, kappa: 0x3ba, lambda: 0x3bb, mu: 0x3bc, nu: 0x3bd, xi: 0x3be, omicron: 0x3bf, pi: 0x3c0,
    rho: 0x3c1, sigmaf: 0x3c2, sigma: 0x3c3, tau: 0x3c4, upsilon: 0x3c5, phi: 0x3c6, chi: 0x3c7, psi: 0x3c8, omega: 0x3c9,
  }).map(([name, code]) => [name, String.fromCodePoint(code)])),
};
/** The parser's remap of numeric references 128-159 (windows-1252). */
const WINDOWS_1252 = [0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178];

export function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,8})|([a-zA-Z][a-zA-Z0-9]*));/g, (whole, dec: string, hex: string, name: string) => {
    if (name) return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name]! : whole;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
    if (code >= 128 && code <= 159) return String.fromCodePoint(WINDOWS_1252[code - 128]!);
    return String.fromCodePoint(code);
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
  /** Where each string in `content` came from in the source, in the same order. */
  readonly runs: { readonly start: number; readonly end: number }[];
}

const HEAD_TAGS = new Set(['title', 'meta', 'link', 'style', 'script', 'base', 'noscript', 'template']);
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const NOT_USABLE = new Set(['html', 'body', 'script', 'style', 'head', 'meta', 'link', 'template', 'noscript', 'option', 'br', 'iframe', 'title']);
const TEXT_BLOCKERS = new Set(['script', 'style', 'textarea', 'select', 'input']);
/** Elements with a box even when they hold no text, so the picker lists them under their tag-name label. */
const REPLACED = new Set(['img', 'svg', 'canvas', 'video', 'audio', 'hr', 'input', 'textarea', 'select', 'object', 'embed', 'picture']);
const BLOCKS_CLOSING_P = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul', 'figure']);

function buildTree(html: string): Node_[] {
  const tags = scanTags(html);
  const all: Node_[] = [];
  const root: Node_ = { name: '#root', attrs: new Map(), parent: null, content: [], hidden: false, textBlocked: false, displayNone: false, runs: [] };
  let top = root;
  const stack: Node_[] = [root];
  let cursor = 0;
  let inHead = false;
  const addText = (to: number) => {
    const start = cursor;
    const raw = html.slice(cursor, to);
    cursor = to;
    if (inHead || TEXT_BLOCKERS.has(top.name) || top.name === 'title') return;
    const text = decodeEntities(raw.replace(/<!--[\s\S]*?-->/g, '').replace(/<[!?][^>]*>/g, ''));
    if (text !== '') { top.content.push(text); top.runs.push({ start, end: to }); }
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
    // A document may omit </head>: anything that cannot live in a head ends it, as the parser does.
    if (inHead && !HEAD_TAGS.has(tag.name)) inHead = false;
    if (inHead) continue;
    implicitClose(tag.name);
    if (tag.name === 'tr' && top.name === 'table') {
      // The HTML parser puts rows in an implicit <tbody>; the picker sees that element, so it must be counted.
      const body: Node_ = { name: 'tbody', attrs: new Map(), parent: top, content: [], hidden: top.hidden, textBlocked: top.textBlocked, displayNone: false, runs: [] };
      top.content.push(body); all.push(body); stack.push(body); top = body;
    }
    const source = html.slice(tag.start, tag.end);
    const attrs = attributesOf(source, tag.name.length);
    const style = (attrs.get('style') ?? '').toLowerCase();
    const own = attrs.has('hidden') || attrs.get('aria-hidden') === 'true' || /display\s*:\s*none/.test(style) || /visibility\s*:\s*hidden/.test(style) ||
      attrs.get('type') === 'hidden' || attrs.get('type') === 'password' || tag.name === 'template' || tag.name === 'noscript';
    const node: Node_ = {
      name: tag.name, attrs, parent: top, content: [], runs: [],
      hidden: top.hidden || own,
      displayNone: /display\s*:\s*none/.test(style),
      textBlocked: top.textBlocked || tag.name === 'template' || /visibility\s*:\s*hidden/.test(style) || TEXT_BLOCKERS.has(tag.name) || attrs.has('contenteditable') || attrs.has('hidden') || attrs.get('aria-hidden') === 'true',
    };
    top.content.push(node);
    all.push(node);
    if (!VOID.has(tag.name) && !source.endsWith('/>')) { stack.push(node); top = node; }
  }
  addText(html.length);
  return all;
}

const squash = (value: string) => value.replace(/\s+/g, ' ').trim();

interface Label {
  /** What the picker reports (at most 160 characters). */
  readonly label: string;
  /** All visible text of the element, uncapped, for finding a quote. */
  readonly full: string;
  /** Nothing to show: no accessible name and no visible text. The picker falls back to the tag name. */
  readonly empty: boolean;
}

function labelOf(node: Node_): Label {
  const named = node.attrs.get('aria-label') || node.attrs.get('alt');
  if (named) { const label = squash(named).slice(0, 160); return { label, full: label, empty: false }; }
  if (node.name === 'input' || node.name === 'textarea' || node.name === 'select' || node.attrs.has('contenteditable')) {
    return { label: node.name, full: node.name, empty: false };
  }
  const gather = (cap: number) => {
    let text = '';
    const walk = (n: Node_) => {
      for (const part of n.content) {
        if (text.length >= cap) return;
        if (typeof part === 'string') { if (!n.textBlocked && !n.displayNone) text += ' ' + part; }
        else walk(part);
      }
    };
    walk(node);
    return squash(text);
  };
  const capped = gather(320).slice(0, 160);
  return { label: capped || node.name, full: gather(Infinity), empty: capped === '' };
}

/** The picker's hash (FNV-1a over UTF-16 units), so ids match what it reports. */
function pickerHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

/** Every anchor the stock picker would report for this page, in document order, with its `data-artifact-key`. */
export function pickerAnchors(html: string): (PickerAnchor & { readonly node: object; readonly full: string })[] {
  return scanAnchors(buildTree(html));
}

function scanAnchors(tree: Node_[]): (PickerAnchor & { readonly node: object; readonly full: string })[] {
  const counts = new Map<string, number>();
  const out: (PickerAnchor & { readonly node: object; readonly full: string })[] = [];
  for (const node of tree) {
    if (out.length >= 1500) break;
    if (NOT_USABLE.has(node.name) || node.hidden) continue;
    const { label: text, full, empty } = labelOf(node);
    // A wrapper with nothing visible in it has no box, so the picker never lists it.
    if (empty && !REPLACED.has(node.name)) continue;
    const base = `${node.name}:${pickerHash(text.slice(0, 80))}`;
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    const key = node.attrs.get('data-artifact-key');
    out.push({ anchorId: `${base}:${n}`, kind: node.name, text, key: key === undefined || key.trim() === '' ? null : key, node, full });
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
  const matches = anchors.filter((a) => a.full.toLowerCase().includes(wanted));
  const ancestors = (n: Node_) => { const set = new Set<Node_>(); for (let p = n.parent; p; p = p.parent) set.add(p); return set; };
  const inner = matches.find((m) => !matches.some((o) => o !== m && ancestors(o.node as Node_).has(m.node as Node_)));
  return inner ? { anchorId: inner.anchorId, kind: inner.kind, text: inner.text } : null;
}

/** Elements that sit inside a line of text. A block made only of these reads as one run of words. */
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'del', 'em', 'i', 'ins', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr', 'font', 'button']);

export interface BlockRuns {
  readonly kind: string;
  /** Source ranges of the block's visible text, in document order. Tags are never inside a range. */
  readonly runs: readonly { readonly start: number; readonly end: number }[];
  /** False when the block holds other blocks, line breaks or controls, so its text is not one editable line. */
  readonly inline: boolean;
}

/** The visible text of the block the picker calls `anchorId`, as ranges of the source. `null` when no such block. */
export function blockRuns(html: string, anchorId: string): BlockRuns | null {
  const found = pickerAnchors(html).find((a) => a.anchorId === anchorId);
  if (!found) return null;
  const runs: { start: number; end: number }[] = [];
  let inline = !TEXT_BLOCKERS.has(found.kind) && found.kind !== 'pre';
  const walk = (n: Node_) => {
    let text = 0;
    for (const part of n.content) {
      if (typeof part === 'string') {
        const run = n.runs[text++];
        if (run && !n.textBlocked && !n.displayNone) runs.push(run);
      } else {
        if (!INLINE.has(part.name)) inline = false;
        walk(part);
      }
    }
  };
  walk(found.node as Node_);
  return { kind: found.kind, runs, inline };
}
