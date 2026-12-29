/**
 * Suggestion: a small edit somebody proposes on a comment, and somebody else accepts or rejects (ADR 0016
 * section 4, ADR 0017 section 3).
 *
 * It is a comment that carries a patch, not a version: no reader is served the edited page until a person with edit
 * rights accepts it. Everything here is pure. Who may propose and who may decide is the application layer's question.
 */

import { conflict, invalid } from '../errors.ts';
import { FORBIDDEN_CHARS } from './origin.ts';
import type { CommentEntry, ThreadState } from './thread.ts';

export interface SuggestionEdit {
  readonly oldStr: string;
  readonly newStr: string;
}

export type SuggestionStatus = 'pending' | 'accepted' | 'rejected' | 'stale' | 'withdrawn' | 'expired';
const STATUSES: readonly SuggestionStatus[] = ['pending', 'accepted', 'rejected', 'stale', 'withdrawn', 'expired'];

export interface Suggestion {
  readonly id: string;
  /** The version the edits were written against. */
  readonly baseVersion: number;
  /** Ordered literal replacements, the same shape `artifact_update` takes. */
  readonly edits: readonly SuggestionEdit[];
  readonly status: SuggestionStatus;
  /** Reserved for ADR 0016's handoffs, which this kit does not have yet: always `null` today. */
  readonly handoffId: string | null;
  /** The version accepting it created. */
  readonly resultVersion: number | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  /** Why it was rejected, when the person said so. Plain text. */
  readonly reason: string | null;
  /** Always `false` today: nothing accepts a suggestion without a person. */
  readonly autoAccepted: boolean;
}

export interface SuggestionLimits {
  readonly maxEdits: number;
  readonly maxOldChars: number;
  /** UTF-8 bytes of every `newStr` together: "a small edit" made concrete. */
  readonly maxInsertedBytes: number;
  readonly maxPendingPerThread: number;
  readonly maxPendingPerArtifact: number;
  /** The same words and the same edits again within this long are a repeat, not a second suggestion. */
  readonly duplicateWindowMs: number;
  /** How long a suggestion waits for a decision. */
  readonly expiresAfterMs: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SUGGESTION_LIMITS: SuggestionLimits = Object.freeze({
  maxEdits: 10,
  maxOldChars: 4000,
  maxInsertedBytes: 8 * 1024,
  maxPendingPerThread: 3,
  maxPendingPerArtifact: 20,
  duplicateWindowMs: 5 * 60 * 1000,
  expiresAfterMs: 14 * DAY_MS,
});
export const MAX_REJECT_REASON_CHARS = 500;

/**
 * A suggestion's id names its thread and its comment, so a route that has only the id finds the thread without a
 * second index, and no id generator has to be added to a host's `Runtime`.
 */
export const SUGGESTION_ID_PATTERN = /^sug_([a-z0-9]{16})_([1-9][0-9]{0,6})$/;

export function suggestionIdFor(commentId: string): string {
  const match = /^thr_([a-z0-9]{16})_c([1-9][0-9]{0,6})$/.exec(commentId);
  if (!match) throw invalid('A suggestion needs a comment with a kit id', { commentId });
  return `sug_${match[1]}_${match[2]}`;
}

/** The thread and comment a suggestion id points at. */
export function parseSuggestionId(id: string): { threadId: string; commentId: string } {
  const match = SUGGESTION_ID_PATTERN.exec(id);
  if (!match) throw invalid('Not a suggestion id', { value: id });
  return { threadId: `thr_${match[1]}`, commentId: `thr_${match[1]}_c${match[2]}` };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const utf8 = new TextEncoder();

/** Check the shape and size of proposed edits. Refuses, never trims, so what is stored is what was sent. */
export function validateSuggestionEdits(input: unknown, limits: SuggestionLimits): readonly SuggestionEdit[] {
  if (!Array.isArray(input) || input.length === 0) throw invalid('A suggestion needs `edits`: a list of { oldStr, newStr } replacements');
  if (input.length > limits.maxEdits) throw invalid(`A suggestion is limited to ${limits.maxEdits} edits`, { max: limits.maxEdits });
  let inserted = 0;
  const edits = input.map((raw: unknown, index): SuggestionEdit => {
    if (!isRecord(raw) || typeof raw.oldStr !== 'string' || typeof raw.newStr !== 'string') {
      throw invalid(`Edit ${index + 1} must be { oldStr, newStr }, both strings`, { index });
    }
    for (const key of Object.keys(raw)) if (key !== 'oldStr' && key !== 'newStr') throw invalid(`Edit ${index + 1} has an unknown field: ${key}`, { index });
    if (raw.oldStr.length === 0) throw invalid(`Edit ${index + 1} has an empty oldStr`, { index });
    if (raw.oldStr.length > limits.maxOldChars) throw invalid(`Edit ${index + 1}: oldStr is limited to ${limits.maxOldChars} characters`, { index, max: limits.maxOldChars });
    inserted += utf8.encode(raw.newStr).length;
    return { oldStr: raw.oldStr, newStr: raw.newStr };
  });
  if (inserted > limits.maxInsertedBytes) {
    throw invalid(`A suggestion may insert at most ${limits.maxInsertedBytes} bytes in total; this one inserts ${inserted}`, { max: limits.maxInsertedBytes, inserted });
  }
  return edits;
}

/** One change as plain text. `before` and `after` are the page's own words on either side. Never markup to render. */
export interface SuggestionHunk {
  readonly before: string;
  readonly removed: string;
  readonly added: string;
  readonly after: string;
}

const CONTEXT_CHARS = 80;
const isWord = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
/** Between the two halves of a surrogate pair is not a place to cut. */
const splitsPair = (s: string, at: number): boolean =>
  at > 0 && at < s.length && /[\uD800-\uDBFF]/.test(s[at - 1]!) && /[\uDC00-\uDFFF]/.test(s[at]!);

function hunkAt(page: string, at: number, edit: SuggestionEdit): SuggestionHunk {
  // An edit usually carries surrounding text to make it unique. Move what did not change into the context, on word
  // boundaries, so a reader sees the words that differ rather than a paragraph twice.
  const { oldStr, newStr } = edit;
  const max = Math.min(oldStr.length, newStr.length);
  let lead = 0;
  while (lead < max && oldStr[lead] === newStr[lead]) lead++;
  while (lead > 0 && (splitsPair(oldStr, lead) || splitsPair(newStr, lead) ||
    (isWord(oldStr[lead - 1]) && (isWord(oldStr[lead]) || isWord(newStr[lead]))))) lead--;
  let tail = 0;
  while (tail < max - lead && oldStr[oldStr.length - 1 - tail] === newStr[newStr.length - 1 - tail]) tail++;
  while (tail > 0 && (splitsPair(oldStr, oldStr.length - tail) || splitsPair(newStr, newStr.length - tail) ||
    (isWord(oldStr[oldStr.length - tail]) && (isWord(oldStr[oldStr.length - tail - 1]) || isWord(newStr[newStr.length - tail - 1]))))) tail--;
  const start = at + lead;
  const end = at + oldStr.length - tail;
  let from = Math.max(0, start - CONTEXT_CHARS);
  if (splitsPair(page, from)) from--;
  let to = Math.min(page.length, end + CONTEXT_CHARS);
  if (splitsPair(page, to)) to++;
  return {
    before: page.slice(from, start),
    removed: oldStr.slice(lead, oldStr.length - tail),
    added: newStr.slice(lead, newStr.length - tail),
    after: page.slice(end, to),
  };
}

/**
 * Apply edits in order, each against the result of the one before. Every `oldStr` must be in the page exactly once.
 *
 * Stricter than `artifact_update` in one way: two matches that OVERLAP ("aa" in "aaa") count as two. The author of an
 * update sees the result and can undo it; the person accepting a suggestion is approving a place, so there must be
 * only one. Whatever passes here applies identically through `artifact_update`'s own edits.
 */
export function applySuggestionEdits(html: string, edits: readonly SuggestionEdit[]): { html: string; hunks: SuggestionHunk[] } {
  let page = html;
  const hunks: SuggestionHunk[] = [];
  for (const [index, edit] of edits.entries()) {
    const at = page.indexOf(edit.oldStr);
    if (at === -1) throw invalid(`Edit ${index + 1} did not match anything in this version`, { index });
    if (page.indexOf(edit.oldStr, at + 1) !== -1) throw invalid(`Edit ${index + 1} matches more than once; include more context`, { index });
    hunks.push(hunkAt(page, at, edit));
    page = page.slice(0, at) + edit.newStr + page.slice(at + edit.oldStr.length);
  }
  if (page === html) throw invalid('These edits change nothing');
  return { html: page, hunks };
}

/** Read a suggestion back from storage. Lenient: a row this build cannot read is a plain comment, not a broken thread. */
export function readSuggestion(stored: unknown): Suggestion | null {
  let value = stored;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!isRecord(value) || typeof value.id !== 'string' || !SUGGESTION_ID_PATTERN.test(value.id)) return null;
  if (!Number.isSafeInteger(value.baseVersion) || !STATUSES.includes(value.status as SuggestionStatus) || !Array.isArray(value.edits)) return null;
  const edits: SuggestionEdit[] = [];
  for (const edit of value.edits as unknown[]) {
    if (!isRecord(edit) || typeof edit.oldStr !== 'string' || typeof edit.newStr !== 'string') return null;
    edits.push({ oldStr: edit.oldStr, newStr: edit.newStr });
  }
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return {
    id: value.id,
    baseVersion: value.baseVersion as number,
    edits,
    status: value.status as SuggestionStatus,
    handoffId: text(value.handoffId),
    resultVersion: Number.isSafeInteger(value.resultVersion) ? (value.resultVersion as number) : null,
    decidedBy: text(value.decidedBy),
    decidedAt: text(value.decidedAt),
    reason: text(value.reason),
    autoAccepted: value.autoAccepted === true,
  };
}

/** The suggestion a comment carries. Absent, which is every comment stored before suggestions existed, reads as `null`. */
export const suggestionOf = (comment: Pick<CommentEntry, 'suggestion'>): Suggestion | null => readSuggestion(comment.suggestion);

export const suggestionExpiresAt = (comment: Pick<CommentEntry, 'createdAt'>, limits: SuggestionLimits): string =>
  new Date(Date.parse(comment.createdAt) + limits.expiresAfterMs).toISOString();

/**
 * The status as of `now`. Expiry is worked out when somebody looks, so no sweeper is needed and none can be late. A
 * comment whose time cannot be read counts as expired: an unreadable date is not a reason to keep a patch open.
 */
export function statusAt(comment: CommentEntry, suggestion: Suggestion, now: Date, limits: SuggestionLimits): SuggestionStatus {
  if (suggestion.status !== 'pending') return suggestion.status;
  const created = Date.parse(comment.createdAt);
  return Number.isFinite(created) && now.getTime() < created + limits.expiresAfterMs ? 'pending' : 'expired';
}

const sameEdits = (a: readonly SuggestionEdit[], b: readonly SuggestionEdit[]): boolean =>
  a.length === b.length && a.every((edit, i) => edit.oldStr === b[i]!.oldStr && edit.newStr === b[i]!.newStr);

/** The waiting-room rules: how many may be pending at once, and that a repeat is refused. */
export function assertRoomForSuggestion(input: {
  readonly threads: readonly ThreadState[];
  readonly threadId: string | null;
  readonly body: string;
  readonly edits: readonly SuggestionEdit[];
  readonly now: Date;
  readonly limits: SuggestionLimits;
}): void {
  const { limits, now } = input;
  let onArtifact = 0;
  let onThread = 0;
  for (const thread of input.threads) {
    for (const comment of thread.comments) {
      const suggestion = suggestionOf(comment);
      if (!suggestion) continue;
      // Whatever became of the first one, the same words and edits seconds later are a retry.
      const age = now.getTime() - Date.parse(comment.createdAt);
      if (age >= 0 && age < limits.duplicateWindowMs && comment.body === input.body.trim() && sameEdits(suggestion.edits, input.edits)) {
        throw conflict('The same suggestion was made a moment ago', { suggestionId: suggestion.id, threadId: thread.id });
      }
      if (statusAt(comment, suggestion, now, limits) !== 'pending') continue;
      onArtifact++;
      if (thread.id === input.threadId) onThread++;
    }
  }
  if (onThread >= limits.maxPendingPerThread) {
    throw conflict(`This thread already has ${onThread} suggestions waiting for a decision`, { max: limits.maxPendingPerThread });
  }
  if (onArtifact >= limits.maxPendingPerArtifact) {
    throw conflict(`This artifact already has ${onArtifact} suggestions waiting for a decision`, { max: limits.maxPendingPerArtifact });
  }
}

/** An optional reason for a rejection: one line of plain text, refused rather than cleaned up. */
export function validateRejectReason(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'string') throw invalid('reason must be a string');
  const reason = input.trim();
  if (reason === '') return null;
  if ([...reason].length > MAX_REJECT_REASON_CHARS) throw invalid(`reason is limited to ${MAX_REJECT_REASON_CHARS} characters`, { max: MAX_REJECT_REASON_CHARS });
  if (FORBIDDEN_CHARS.test(reason)) throw invalid('reason must be one line of plain text');
  return reason;
}
