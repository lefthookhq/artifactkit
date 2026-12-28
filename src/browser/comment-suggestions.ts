/**
 * The suggestion card and the "Suggest edit" form of the comment viewer (ADR 0016 section 7).
 *
 * A suggestion is page source somebody else wrote, so nothing here ever becomes markup: every value is set as text, and
 * characters that would hide or reorder it are spelled out, because a person is about to approve what they see.
 */

import type { SuggestionPreview } from '../application/suggestions.ts';
import type { EditableBlock } from '../domain/comment/block-edit.ts';
import { suggestionOf, type Suggestion, type SuggestionHunk } from '../domain/comment/suggestion.ts';
import type { CommentEntry } from '../domain/comment/thread.ts';

/** The host's suggestion calls. A `CommentClient` without one shows suggestions and offers no actions on them. */
export interface SuggestionClient {
  /** The full words of a block; the picker's own label is cut at 160 characters. */
  block(input: { version: number; anchorId: string }): Promise<Pick<EditableBlock, 'text' | 'editable' | 'reason'>>;
  propose(input: { version: number; anchorId: string; text: string; body: string }): Promise<unknown>;
  preview(suggestionId: string): Promise<SuggestionPreview>;
  accept(suggestionId: string, expectedVersion: number): Promise<unknown>;
  reject(suggestionId: string, reason: string | null): Promise<unknown>;
  withdraw(suggestionId: string): Promise<unknown>;
}

export interface CommentSuggestionOptions {
  /** Offer "Suggest edit" on a selected block. Default false. The server decides again. */
  propose?: boolean;
  /** Offer Accept and Reject on a pending suggestion. Default false. The server decides again. */
  decide?: boolean;
  /** Is this comment the reader's own? Their pending suggestion gets Withdraw instead, since nobody accepts their own. */
  isOwn?: (comment: CommentEntry) => boolean;
  /** An accepted suggestion became this version, so the host can load it. */
  onAccepted?: () => void;
}

/** Controls, zero-width characters and direction overrides, which would let the text read differently from what it is. */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/gu;
export const visibleText = (value: string): string =>
  value.replace(HIDDEN, (c) => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`);

export type PreviewState = SuggestionPreview | 'loading' | 'failed' | undefined;

export interface SuggestionCardTools {
  readonly element: <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => HTMLElementTagNameMap[K];
  readonly button: (text: string, action: () => void, className?: string) => HTMLButtonElement;
}
export interface SuggestionCardState {
  readonly preview: PreviewState;
  readonly busy: boolean;
  readonly may: { readonly decide: boolean; readonly withdraw: boolean };
  /** The reject form is open, with this draft reason. */
  readonly rejecting: string | null;
}
export interface SuggestionCardActions {
  accept(suggestion: Suggestion, expectedVersion: number): void;
  startReject(suggestion: Suggestion): void;
  draftReason(suggestion: Suggestion, reason: string): void;
  cancelReject(): void;
  reject(suggestion: Suggestion): void;
  withdraw(suggestion: Suggestion): void;
}

const STATUS: Record<Suggestion['status'], string> = {
  pending: 'Waiting for a decision', accepted: 'Accepted', rejected: 'Rejected', stale: 'Out of date', withdrawn: 'Withdrawn', expired: 'Expired',
};

function hunkRows({ element }: SuggestionCardTools, hunk: SuggestionHunk): HTMLElement {
  const list = element('dl', '', 'sg-hunk');
  const row = (name: string, changed: HTMLElement) => {
    const value = element('dd');
    value.append(element('span', visibleText(hunk.before), 'sg-context'), changed, element('span', visibleText(hunk.after), 'sg-context'));
    list.append(element('dt', name), value);
  };
  // Said in words as well as colour: "Before" and "After" are what a screen reader and a monochrome print still have.
  row('Before', element('del', visibleText(hunk.removed)));
  row('After', element('ins', visibleText(hunk.added)));
  return list;
}

export function suggestionCard(tools: SuggestionCardTools, comment: CommentEntry, state: SuggestionCardState, on: SuggestionCardActions): HTMLElement | null {
  const suggestion = suggestionOf(comment);
  if (!suggestion) return null;
  const { element, button } = tools;
  const preview = typeof state.preview === 'object' ? state.preview : null;
  const status = preview?.status ?? suggestion.status;
  const pending = status === 'pending';
  const card = element('section', '', 'suggestion');
  card.setAttribute('part', 'suggestion'); card.setAttribute('aria-label', `Suggested edit by ${comment.authorName}`);
  card.dataset.status = status;
  const head = element('div', '', 'sg-head');
  head.append(element('strong', 'Suggested edit'), element('span', suggestion.resultVersion ? `${STATUS[status]} in v${suggestion.resultVersion}` : STATUS[status], 'sg-status'));
  card.append(head);

  const where = !preview || !pending ? `Written against v${suggestion.baseVersion}`
    : !preview.applies ? `Does not apply to v${preview.currentVersion}`
    : preview.rebasedFrom ? `Applies to v${preview.currentVersion} (suggested against v${preview.rebasedFrom})` : `Applies to v${preview.currentVersion}`;
  card.append(element('span', where, 'meta'));
  if (preview && !preview.applies && preview.problem) card.append(element('p', visibleText(preview.problem), 'sg-problem'));

  const diff = element('div', '', 'sg-diff'); diff.setAttribute('part', 'suggestion-diff');
  // It scrolls, so the keyboard has to be able to reach it.
  diff.tabIndex = 0; diff.setAttribute('role', 'group'); diff.setAttribute('aria-label', 'Suggested change');
  const hunks = preview?.hunks ?? suggestion.edits.map((edit): SuggestionHunk => ({ before: '', removed: edit.oldStr, added: edit.newStr, after: '' }));
  diff.append(...hunks.map((hunk) => hunkRows(tools, hunk)));
  card.append(diff);
  if (suggestion.reason) card.append(element('p', `Reason: ${visibleText(suggestion.reason)}`, 'sg-reason'));
  if (!pending && status !== 'stale') return card;

  const actions = element('div', '', 'actions');
  if (state.may.withdraw && pending) actions.append(button('Withdraw', () => on.withdraw(suggestion)));
  if (state.may.decide && pending && state.rejecting === null) {
    // Accepting needs the version the diff was worked out against, so without a preview there is nothing to accept.
    const accept = button(preview?.applies ? `Accept as v${preview.currentVersion + 1}` : 'Accept', () => { if (preview?.applies) on.accept(suggestion, preview.currentVersion); }, 'submit');
    accept.disabled = preview?.applies !== true;
    actions.append(accept, button('Reject', () => on.startReject(suggestion)));
    if (state.preview === 'failed') card.append(element('p', 'Could not check this against the current page. Try Refresh.', 'sg-problem'));
  }
  if (state.may.decide && pending && state.rejecting !== null) {
    const form = element('form', '', 'wreply sg-reject');
    const reason = element('textarea'); reason.rows = 2; reason.maxLength = 500; reason.value = state.rejecting;
    reason.setAttribute('aria-label', 'Why reject it? Optional'); reason.placeholder = 'Why? (optional)'; reason.dataset.thread = `reject:${suggestion.id}`;
    reason.addEventListener('input', () => on.draftReason(suggestion, reason.value));
    const send = element('button', 'Reject suggestion', 'submit'); send.type = 'submit';
    const row = element('div', '', 'pop-row'); row.append(button('Cancel', () => on.cancelReject()), send);
    form.addEventListener('submit', (event) => { event.preventDefault(); on.reject(suggestion); });
    form.append(reason, row); card.append(form);
  }
  if (actions.childElementCount > 0) card.append(actions);
  if (state.busy) for (const control of Array.from(card.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>('button,textarea'))) control.disabled = true;
  return card;
}
