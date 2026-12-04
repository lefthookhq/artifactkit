/**
 * A deliberately small HTML tag scanner: just enough to find the tags that matter at the TOP LEVEL of
 * a document (`<head>`, `<html>`, the doctype, a `<title>`) without being fooled by the same text
 * inside a comment, a `<script>` string or a `<textarea>`. Regex alone cannot do that, and the two
 * callers (the fragment normalizer and the serve-time injector) both mutate pages they did not write.
 *
 * It is not an HTML parser and does not try to be one: it never builds a tree, never repairs markup,
 * and on anything it cannot read (an unterminated tag) it stops and reports what it saw so far.
 */

export interface ScannedTag {
  /** Lower-cased tag name, or `!doctype`. */
  readonly name: string;
  readonly closing: boolean;
  /** Offset of `<`. */
  readonly start: number;
  /** Offset just past `>`. */
  readonly end: number;
}

/** Elements whose content is text, not markup: a `<` inside them starts nothing. */
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

const isNameStart = (c: string): boolean => /[A-Za-z]/.test(c);

export function scanTags(html: string): ScannedTag[] {
  const tags: ScannedTag[] = [];
  const length = html.length;
  let i = 0;

  // Case-insensitive search by regex, not by lower-casing the page: some characters change length
  // when lower-cased, which would shift every offset this scanner reports.
  const find = (name: string, from: number): number => {
    const pattern = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
    pattern.lastIndex = from;
    return pattern.exec(html)?.index ?? -1;
  };

  while (i < length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    i = lt;

    if (html.startsWith('<!--', i)) {
      const close = html.indexOf('-->', i + 4);
      if (close === -1) break;
      i = close + 3;
      continue;
    }

    if (html.startsWith('<!', i) || html.startsWith('<?', i)) {
      const close = html.indexOf('>', i + 2);
      if (close === -1) break;
      const body = html.slice(i + 2, close);
      if (/^doctype\b/i.test(body)) tags.push({ name: '!doctype', closing: false, start: i, end: close + 1 });
      i = close + 1;
      continue;
    }

    const closing = html[i + 1] === '/';
    const nameAt = i + (closing ? 2 : 1);
    if (!isNameStart(html[nameAt] ?? '')) {
      i += 1;
      continue;
    }

    let n = nameAt;
    while (n < length && /[A-Za-z0-9:_-]/.test(html[n] ?? '')) n++;
    const name = html.slice(nameAt, n).toLowerCase();

    // Walk attributes, honouring quotes, to the real closing `>`.
    let quote: string | null = null;
    let end = -1;
    for (let j = n; j < length; j++) {
      const c = html[j] as string;
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        end = j + 1;
        break;
      }
    }
    if (end === -1) break;
    tags.push({ name, closing, start: i, end });
    i = end;

    if (!closing && RAW_TEXT.has(name)) {
      const close = find(name, i);
      if (close === -1) break;
      i = close;
    }
  }
  return tags;
}
