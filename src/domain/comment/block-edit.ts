/**
 * From "this block should say …" to an exact edit. A person picks a block and rewrites its words; the page is HTML,
 * so somebody has to find which source characters those words are. The result is an ordinary `{ oldStr, newStr }` that
 * goes through the same validation as any other suggestion.
 *
 * It changes words and nothing else: typed text is escaped, and a change that would run across a tag (half of a link,
 * the start of bold text) is refused instead of guessed.
 */

import { blockRuns, decodeEntities } from '../anchor/keys.ts';
import { invalid } from '../errors.ts';
import type { SuggestionEdit } from './suggestion.ts';

export interface EditableBlock {
  readonly kind: string;
  /** The block's words as a reader sees them, spaces collapsed. Uncapped, unlike an anchor's label. */
  readonly text: string;
  readonly editable: boolean;
  /** Why it is not editable, in words for the person. */
  readonly reason: string | null;
}

/** One displayed character and the source it came from. */
interface Unit { readonly text: string; readonly start: number; end: number; readonly run: number }

const TOKEN = /<!--[\s\S]*?-->|<[!?][^>]*>|&(?:#\d{1,8}|#[xX][0-9a-fA-F]{1,8}|[a-zA-Z][a-zA-Z0-9]*);|[\s\S]/gu;

function unitsOf(html: string, runs: readonly { readonly start: number; readonly end: number }[]): Unit[] {
  const units: Unit[] = [];
  let piece = 0;
  for (const run of runs) {
    piece++;
    for (const match of html.slice(run.start, run.end).matchAll(TOKEN)) {
      const raw = match[0];
      const start = run.start + match.index;
      const end = start + raw.length;
      if (raw.startsWith('<') && raw.length > 1) { piece++; continue; } // a comment inside the text splits it, like a tag
      const text = raw.length > 1 && raw.startsWith('&') ? decodeEntities(raw) : raw;
      const last = units.at(-1);
      if (/^\s+$/u.test(text)) {
        // Collapse white space the way the page shows it; the one space stands for the whole stretch.
        if (last?.text === ' ') { if (last.run === piece) last.end = end; continue; }
        units.push({ text: ' ', start, end, run: piece });
      } else units.push({ text, start, end, run: piece });
    }
  }
  while (units[0]?.text === ' ') units.shift();
  while (units.at(-1)?.text === ' ') units.pop();
  return units;
}

export function readBlock(html: string, anchorId: string): EditableBlock | null {
  const block = blockRuns(html, anchorId);
  if (!block) return null;
  const text = unitsOf(html, block.runs).map((unit) => unit.text).join('');
  const reason = text === ''
    ? 'This element has no text to change'
    : block.inline ? null : 'This element holds other elements; choose one paragraph, heading or list item';
  return { kind: block.kind, text, editable: reason === null, reason };
}

const escapeText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** `oldStr` may be at most 4000 characters, so there is no point looking for uniqueness further out than this. */
const MAX_CONTEXT = 1900;

/** The one edit that makes the block read `text`. Throws `invalid`, in words for the person, when there is not one. */
export function editForBlock(html: string, anchorId: string, text: string): SuggestionEdit {
  const block = blockRuns(html, anchorId);
  if (!block) throw invalid('That element is not in this version', { anchorId });
  const current = readBlock(html, anchorId)!;
  if (!current.editable) throw invalid(current.reason ?? 'This element cannot be edited as text', { anchorId });
  const wanted = Array.from(text.replace(/\s+/g, ' ').trim());
  if (wanted.length === 0) throw invalid('Write the new text for this element');

  const units = unitsOf(html, block.runs);
  let lead = 0;
  while (lead < units.length && lead < wanted.length && units[lead]!.text === wanted[lead]) lead++;
  let tail = 0;
  while (tail < units.length - lead && tail < wanted.length - lead && units[units.length - 1 - tail]!.text === wanted[wanted.length - 1 - tail]) tail++;
  const changed = units.slice(lead, units.length - tail);
  const added = wanted.slice(lead, wanted.length - tail).join('');
  if (changed.length === 0 && added === '') throw invalid('The text is the same as it is now');
  if (changed.length > 0 && changed[0]!.run !== changed.at(-1)!.run) {
    throw invalid('That change runs across formatting, such as a link or bold text. Suggest one part at a time');
  }
  // With nothing removed, the new words join the text before them, so they do not land inside a link that follows.
  const start = changed.length > 0 ? changed[0]!.start : lead > 0 ? units[lead - 1]!.end : units[0]!.start;
  const end = changed.length > 0 ? changed.at(-1)!.end : start;

  const inserted = escapeText(added);
  for (let context = end > start ? 0 : 1; context <= MAX_CONTEXT; context = context === 0 ? 1 : context * 2) {
    let from = Math.max(0, start - context);
    let to = Math.min(html.length, end + context);
    if (/[\uDC00-\uDFFF]/.test(html[from] ?? '')) from = Math.max(0, from - 1);
    if (/[\uDC00-\uDFFF]/.test(html[to] ?? '')) to++;
    const oldStr = html.slice(from, to);
    if (html.indexOf(oldStr) === from && html.indexOf(oldStr, from + 1) === -1) {
      return { oldStr, newStr: html.slice(from, start) + inserted + html.slice(end, to) };
    }
  }
  throw invalid('This text appears in several identical places, so the change cannot be pinned to one of them');
}
