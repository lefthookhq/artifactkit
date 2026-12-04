/**
 * SVG sanitiser for `assets` uploads (ADR 0007): a strict ALLOWLIST that parses the document and
 * writes a new one, instead of trying to strip known-bad strings out of the old one.
 *
 * Why parse and re-serialise: a filter over the raw text loses to every encoding trick (entities,
 * odd whitespace in `javascript:`, CDATA, case). Here the input is tokenised as XML, every element and
 * attribute is checked against a list of known-safe names, values are decoded then checked, and the
 * output is built from scratch with its own escaping. Whatever the allowlist does not name does not
 * survive: scripts, event handlers, `<foreignObject>`, `<style>`/`<link>`, animation elements
 * (`animate`, `set`, ...), `<a>`, external `<use>`/`href` targets, `data:`/`javascript:` URLs, DOCTYPE
 * with an internal subset (entities), processing instructions (`xml-stylesheet`), comments, and every
 * namespaced element (Inkscape/Sodipodi metadata included).
 *
 * The result is ALSO only ever served so it can be used as an image (`<img>`, CSS `url()`): the blob
 * route refuses navigation to it and sends a sandboxing CSP, so a bug here is not the only defence.
 * Style SVG with attributes, not `<style>` blocks; an inline `style` attribute survives only when each
 * declaration is on the property list and carries no external reference.
 *
 * Unsupported, on purpose: `<image>` keeps its element but loses any non-fragment `href` (so embedded
 * raster data renders blank, as the contract documents), `<feImage>` and `<a>` are removed.
 */

import { assetError } from './assets.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

const MAX_DEPTH = 128;
const MAX_ELEMENTS = 50_000;
const MAX_ATTR_BYTES = 1024 * 1024;

const ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textPath', 'title', 'desc', 'linearGradient', 'radialGradient', 'stop', 'pattern',
  'clipPath', 'mask', 'marker', 'image', 'filter',
  'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feConvolveMatrix', 'feDiffuseLighting',
  'feDisplacementMap', 'feDistantLight', 'feDropShadow', 'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR',
  'feGaussianBlur', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset', 'fePointLight', 'feSpecularLighting',
  'feSpotLight', 'feTile', 'feTurbulence',
]);

/** Elements whose character data is kept (everything else drops text). */
const TEXT_ELEMENTS = new Set(['text', 'tspan', 'textPath', 'title', 'desc']);

/** Elements that may carry a fragment-only `href`/`xlink:href`. */
const HREF_ELEMENTS = new Set(['use', 'linearGradient', 'radialGradient', 'pattern', 'textPath', 'image', 'filter']);

const PRESENTATION = [
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-opacity', 'opacity', 'clip-path', 'clip-rule', 'mask', 'filter',
  'marker-start', 'marker-mid', 'marker-end', 'color', 'display', 'visibility', 'overflow', 'font-family', 'font-size',
  'font-size-adjust', 'font-style', 'font-variant', 'font-weight', 'font-stretch', 'text-anchor', 'text-decoration',
  'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'letter-spacing', 'word-spacing', 'writing-mode',
  'direction', 'unicode-bidi', 'stop-color', 'stop-opacity', 'flood-color', 'flood-opacity', 'lighting-color',
  'mix-blend-mode', 'isolation', 'vector-effect', 'shape-rendering', 'text-rendering', 'image-rendering',
  'color-interpolation', 'color-interpolation-filters', 'paint-order', 'transform', 'transform-origin',
];

const ATTRIBUTES = new Set([
  ...PRESENTATION,
  'id', 'class', 'x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'x1', 'y1', 'x2', 'y2', 'fx', 'fy', 'fr',
  'points', 'd', 'pathLength', 'viewBox', 'preserveAspectRatio', 'version', 'xml:space', 'xml:lang', 'lang',
  'role', 'aria-label', 'aria-hidden', 'aria-labelledby', 'aria-describedby', 'focusable',
  'offset', 'gradientUnits', 'gradientTransform', 'spreadMethod', 'patternUnits', 'patternContentUnits', 'patternTransform',
  'clipPathUnits', 'maskUnits', 'maskContentUnits', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'orient',
  'dx', 'dy', 'rotate', 'textLength', 'lengthAdjust', 'startOffset', 'method', 'spacing', 'side',
  'filterUnits', 'primitiveUnits', 'in', 'in2', 'result', 'mode', 'values', 'type', 'stdDeviation', 'k1', 'k2', 'k3', 'k4',
  'operator', 'baseFrequency', 'numOctaves', 'seed', 'stitchTiles', 'scale', 'xChannelSelector', 'yChannelSelector',
  'surfaceScale', 'diffuseConstant', 'specularConstant', 'specularExponent', 'kernelMatrix', 'order', 'divisor', 'bias',
  'targetX', 'targetY', 'edgeMode', 'kernelUnitLength', 'preserveAlpha', 'radius', 'azimuth', 'elevation',
  'limitingConeAngle', 'pointsAtX', 'pointsAtY', 'pointsAtZ', 'z', 'tableValues', 'slope', 'intercept', 'amplitude', 'exponent',
]);

const URL_ATTRIBUTES = new Set(['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end']);

const STYLE_PROPERTIES = new Set(PRESENTATION.filter((p) => p !== 'transform' && p !== 'transform-origin'));

interface Element_ {
  readonly name: string;
  readonly attrs: Map<string, string>;
  readonly children: (Element_ | string)[];
}

class Refusal extends Error {}

const fail = (message: string): never => {
  throw new Refusal(message);
};

/** Replace the five predefined entities and numeric character references; any other `&` is refused. */
function decode(raw: string): string {
  if (!raw.includes('&')) return raw;
  // One pass: a second pass would see the `&` that `&amp;` just produced and wrongly refuse it.
  return raw.replace(/&([#A-Za-z0-9]*);?/g, (whole, body: string) => {
    if (!whole.endsWith(';')) return fail('an entity reference is missing its semicolon');
    switch (body) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
    }
    const hex = /^#x([0-9a-fA-F]{1,6})$/.exec(body);
    const dec = /^#([0-9]{1,7})$/.exec(body);
    if (!hex && !dec) return fail('an undefined entity is used (entities are not supported)');
    const cp = hex ? parseInt(hex[1] as string, 16) : parseInt((dec as RegExpExecArray)[1] as string, 10);
    const control = cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d;
    if (cp === 0 || control || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return fail('a character reference is not a valid character');
    return String.fromCodePoint(cp);
  });
}

const NAME = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
const SPACE = /[ \t\r\n]/;

function parse(source: string): Element_ {
  let i = 0;
  const n = source.length;
  const stack: Element_[] = [];
  let root: Element_ | null = null;
  let count = 0;

  const skipSpace = () => {
    while (i < n && SPACE.test(source[i] as string)) i++;
  };

  while (i < n) {
    if (source[i] !== '<') {
      const next = source.indexOf('<', i);
      const end = next === -1 ? n : next;
      const text = source.slice(i, end);
      i = end;
      const top = stack[stack.length - 1];
      if (!top) {
        if (text.trim() !== '') fail('text outside the root element');
      } else {
        top.children.push(decode(text));
      }
      continue;
    }
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end === -1) fail('an unterminated comment');
      i = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      if (end === -1) fail('an unterminated CDATA section');
      const top = stack[stack.length - 1];
      if (!top) fail('CDATA outside the root element');
      top?.children.push(source.slice(i + 9, end));
      i = end + 3;
      continue;
    }
    if (source.startsWith('<?', i)) {
      const end = source.indexOf('?>', i + 2);
      if (end === -1) fail('an unterminated processing instruction');
      i = end + 2;
      continue;
    }
    if (source.startsWith('<!', i)) {
      if (!/^<!DOCTYPE\s/i.test(source.slice(i, i + 10))) fail('an unsupported <! declaration');
      let j = i + 9;
      for (; j < n && source[j] !== '>'; j++) {
        if (source[j] === '[') fail('a DOCTYPE with an internal subset (entity declarations) is not allowed');
      }
      if (j >= n) fail('an unterminated DOCTYPE');
      i = j + 1;
      continue;
    }
    if (source[i + 1] === '/') {
      NAME.lastIndex = i + 2;
      const m = NAME.exec(source);
      if (!m) fail('a malformed closing tag');
      let j = NAME.lastIndex;
      while (j < n && SPACE.test(source[j] as string)) j++;
      if (source[j] !== '>') fail('a malformed closing tag');
      const open = stack.pop();
      if (!open || open.name !== (m as RegExpExecArray)[0]) fail('mismatched tags');
      i = j + 1;
      continue;
    }

    NAME.lastIndex = i + 1;
    const nameMatch = NAME.exec(source);
    if (!nameMatch) fail('a malformed tag');
    const name = (nameMatch as RegExpExecArray)[0];
    i = NAME.lastIndex;
    const attrs = new Map<string, string>();
    let selfClosing = false;
    for (;;) {
      const before = i;
      skipSpace();
      const c = source[i];
      if (c === undefined) fail('an unterminated tag');
      if (c === '>') { i++; break; }
      if (c === '/') {
        if (source[i + 1] !== '>') fail('a malformed tag');
        selfClosing = true;
        i += 2;
        break;
      }
      if (i === before) fail('attributes must be separated by whitespace');
      NAME.lastIndex = i;
      const a = NAME.exec(source);
      if (!a) fail('a malformed attribute');
      const attrName = (a as RegExpExecArray)[0];
      i = NAME.lastIndex;
      skipSpace();
      if (source[i] !== '=') fail('an attribute without a value');
      i++;
      skipSpace();
      const quote = source[i];
      if (quote !== '"' && quote !== "'") fail('an unquoted attribute value');
      const end = source.indexOf(quote as string, i + 1);
      if (end === -1) fail('an unterminated attribute value');
      const rawValue = source.slice(i + 1, end);
      if (rawValue.includes('<')) fail('a "<" inside an attribute value');
      if (rawValue.length > MAX_ATTR_BYTES) fail('an attribute value is too long');
      if (attrs.has(attrName)) fail(`a duplicate attribute "${attrName}"`);
      attrs.set(attrName, decode(rawValue));
      i = end + 1;
    }

    if (++count > MAX_ELEMENTS) fail('the document has too many elements');
    const el: Element_ = { name, attrs, children: [] };
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(el);
    else if (root) fail('more than one root element');
    else root = el;
    if (!selfClosing) {
      stack.push(el);
      if (stack.length > MAX_DEPTH) fail('the document is nested too deeply');
    }
  }
  if (stack.length > 0) fail('an element is never closed');
  if (!root) fail('there is no root element');
  return root as Element_;
}

/* ── value checks ─────────────────────────────────────────────────────── */

/** Every `url(...)` in a value must point at a fragment of this document. */
function urlsAreLocal(value: string): boolean {
  if (!/url\(/i.test(value)) return true;
  // The matching below is quadratic on a hostile "url(url(url(..." string; no real paint server reference is this long.
  if (value.length > 2048) return false;
  for (const m of value.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gis)) {
    if (!/^#[^\s'")]+$/.test((m[2] as string).trim())) return false;
  }
  // A `url(` that the pattern above did not consume (unbalanced) is refused too.
  return (value.match(/url\(/gi) ?? []).length === (value.match(/url\(\s*(['"]?)(.*?)\1\s*\)/gis) ?? []).length;
}

/** Characters that never belong in an SVG attribute value we keep. Backslash blocks CSS escapes. */
const HOSTILE = /javascript:|vbscript:|(?<![a-z0-9])data:|expression\s*\(|@import|behavior\s*:|-moz-binding|\\|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/i;

function safeValue(value: string): boolean {
  // Strip whitespace and control characters first: "java\tscript:" must not slip through.
  const squeezed = value.replace(/[\s\u0000-\u001f]+/g, '');
  return !HOSTILE.test(squeezed) && !HOSTILE.test(value);
}

function cleanStyle(value: string): string | null {
  const out: string[] = [];
  for (const declaration of value.split(';')) {
    if (declaration.trim() === '') continue;
    const colon = declaration.indexOf(':');
    if (colon < 1) return null;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const v = declaration.slice(colon + 1).trim();
    if (!STYLE_PROPERTIES.has(property)) continue;
    if (!safeValue(v) || !urlsAreLocal(v) || !/^[#\w\s.,%()+\-'"!/:]*$/.test(v)) continue;
    out.push(`${property}:${v}`);
  }
  return out.length > 0 ? out.join(';') : null;
}

const FRAGMENT = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;

function cleanAttributes(el: Element_): Map<string, string> {
  const out = new Map<string, string>();
  for (const [rawName, value] of el.attrs) {
    if (rawName === 'xmlns') {
      if (value !== SVG_NS) fail('the document is not in the SVG namespace');
      continue;
    }
    if (rawName === 'xmlns:xlink') {
      if (value !== XLINK_NS) fail('an unexpected xlink namespace');
      continue;
    }
    if (rawName.startsWith('xmlns:')) continue; // other prefixes only existed for namespaced content we drop
    if (rawName === 'href' || rawName === 'xlink:href') {
      if (HREF_ELEMENTS.has(el.name) && FRAGMENT.test(value)) out.set(rawName, value);
      continue;
    }
    if (rawName === 'style') {
      const style = cleanStyle(value);
      if (style) out.set('style', style);
      continue;
    }
    if (!ATTRIBUTES.has(rawName)) continue; // includes every on* handler
    if (!safeValue(value) || value.includes('<')) continue;
    if (URL_ATTRIBUTES.has(rawName) && !urlsAreLocal(value)) continue;
    if (value.includes('url(') && !urlsAreLocal(value)) continue;
    out.set(rawName, value);
  }
  return out;
}

/* ── serialisation ────────────────────────────────────────────────────── */

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s: string) => escapeText(s).replace(/"/g, '&quot;').replace(/\t/g, '&#9;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;');

/** `usesXlink` is set by any element that survives with an `xlink:` attribute, so the root can declare the prefix. */
interface WriteState { usesXlink: boolean }

function write(el: Element_, isRoot: boolean, out: string[], state: WriteState): void {
  const cleaned = cleanAttributes(el);
  // On the root the namespace declarations come first, written by us, never copied from the input.
  const attrs = new Map<string, string>(isRoot ? [['xmlns', SVG_NS]] : []);
  for (const [k, v] of cleaned) attrs.set(k, v);
  // `use` with no surviving target does nothing useful and is the vector for external documents.
  if (el.name === 'use' && !attrs.has('href') && !attrs.has('xlink:href')) return;
  if ([...cleaned.keys()].some((k) => k.startsWith('xlink:'))) state.usesXlink = true;

  const kept: string[] = [];
  for (const child of el.children) {
    if (typeof child === 'string') {
      if (TEXT_ELEMENTS.has(el.name) && child !== '') kept.push(escapeText(child));
    } else if (ELEMENTS.has(child.name)) {
      const inner: string[] = [];
      write(child, false, inner, state);
      kept.push(...inner);
    }
    // Anything else (script, style, foreignObject, animate, a, namespaced) is dropped with its subtree.
  }
  // Declared once, on the root, whenever ANY retained node (not only the root) uses the prefix: the input's
  // own declaration is never copied, and an unbound prefix would make the output invalid XML.
  if (isRoot && state.usesXlink) attrs.set('xmlns:xlink', XLINK_NS);
  const rendered = [...attrs].map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('');
  out.push(kept.length === 0 ? `<${el.name}${rendered}/>` : `<${el.name}${rendered}>${kept.join('')}</${el.name}>`);
}

/**
 * Sanitise one SVG document (already decoded as UTF-8). Throws `unsupported_type` when it is not an SVG
 * document at all, and returns the re-encoded, allowlisted text otherwise.
 */
export function sanitizeSvg(source: string): string {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  let root: Element_;
  try {
    root = parse(text);
  } catch (error) {
    if (error instanceof Refusal) throw assetError('unsupported_type', `This is not an SVG document this host can accept: ${error.message}.`);
    throw error;
  }
  if (root.name !== 'svg') throw assetError('unsupported_type', `This is not an SVG document: the root element is <${root.name}>, not <svg>.`);
  try {
    const out: string[] = [];
    write(root, true, out, { usesXlink: false });
    return out.join('');
  } catch (error) {
    if (error instanceof Refusal) throw assetError('unsupported_type', `This is not an SVG document this host can accept: ${error.message}.`);
    throw error;
  }
}
