/**
 * Anchor binding: how a comment thread written against version N finds its block in version N+1.
 *
 * The artifact's comment layer never stores pixels — the document is opaque to the host, and layout
 * is not identity. It stores an anchor id derived from content (`tag:hash(text):ordinal`), and this
 * policy decides, for every re-publish, which of three things happened:
 *
 *   bound    — the same block is still there, untouched
 *   rebound  — the block was edited; it is matched by text similarity and the thread is re-pointed
 *   orphaned — the block is gone; the thread stays visible, quoting what it was about
 *
 * The third case is the important one. Silently dropping a thread because its text changed turns a
 * review into a rumour.
 */

import { invalid } from '../errors.ts';

export interface AnchorRef {
  readonly id: string;
  readonly kind: string;
  /** The first ~80 characters of the block's visible text, normalised. */
  readonly text: string;
}

export interface ThreadAnchor {
  readonly anchorId: string | null;
  readonly anchorText: string | null;
  readonly version: number;
}

export type Binding =
  | { readonly status: 'document' }
  | { readonly status: 'bound'; readonly anchorId: string; readonly exact: true }
  | { readonly status: 'rebound'; readonly anchorId: string; readonly from: string; readonly score: number }
  | { readonly status: 'orphaned'; readonly reason: string; readonly quote: string | null };

export interface BindOptions {
  /** Dice similarity on character trigrams below which a match is not trusted. 0.6 is deliberate. */
  readonly threshold?: number;
}

export function bindAnchor(thread: ThreadAnchor, anchors: readonly AnchorRef[], options: BindOptions = {}): Binding {
  if (thread.anchorId === null) return { status: 'document' };

  const exact = anchors.find((a) => a.id === thread.anchorId);
  if (exact) return { status: 'bound', anchorId: exact.id, exact: true };

  const quote = thread.anchorText;
  if (!quote || anchors.length === 0) {
    return { status: 'orphaned', reason: 'no anchors in the current version', quote };
  }

  const threshold = options.threshold ?? 0.6;
  let best: { anchor: AnchorRef; score: number } | null = null;
  for (const anchor of anchors) {
    // Same tag only: a heading does not become a table because the words survived.
    if (anchor.kind !== kindOf(thread.anchorId)) continue;
    const score = similarity(quote, anchor.text);
    if (!best || score > best.score) best = { anchor, score };
  }

  if (best && best.score >= threshold) {
    return { status: 'rebound', anchorId: best.anchor.id, from: thread.anchorId, score: round(best.score) };
  }
  return {
    status: 'orphaned',
    reason: best ? `best match scored ${round(best.score)}, below ${threshold}` : 'no anchor of the same kind',
    quote,
  };
}

export function kindOf(anchorId: string): string {
  const [kind] = anchorId.split(':');
  if (!kind) throw invalid(`Anchor id has no kind: ${JSON.stringify(anchorId)}`);
  return kind;
}

/** Dice coefficient over character trigrams. Small, dependency-free, and stable across rewording. */
export function similarity(a: string, b: string): number {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const x = norm(a);
  const y = norm(b);
  if (x === y) return 1;
  if (x.length < 3 || y.length < 3) return 0;
  const grams = (s: string) => {
    const out = new Map<string, number>();
    for (let i = 0; i <= s.length - 3; i++) {
      const g = s.slice(i, i + 3);
      out.set(g, (out.get(g) ?? 0) + 1);
    }
    return out;
  };
  const gx = grams(x);
  const gy = grams(y);
  let hit = 0;
  for (const [gram, count] of gx) hit += Math.min(count, gy.get(gram) ?? 0);
  const total = x.length - 2 + (y.length - 2);
  return total === 0 ? 0 : (2 * hit) / total;
}

const round = (n: number) => Math.round(n * 1000) / 1000;
