/**
 * Page policy (ADR 0011, port 3): the three things a host may want to decide about a page before it is
 * stored, without forking the tools. Every member is optional and the defaults are today's behaviour:
 * wrap a fragment only when the caller asked, validate with the kit's own `validatePage`, say nothing.
 *
 * The domain never imports a host validator. The application layer reads `deps.pages`, wraps each hook
 * so that it fails closed, and hands the aggregate a plain function.
 */

import { DomainError, invalid } from '../domain/errors.ts';
import { validatePage, type Limits, type PageReport } from '../domain/policy/contract.ts';
import { normalizeFragmentDetailed } from '../domain/policy/fragment.ts';

/** A message the tool returns to the agent about what the kit or the host did to the page. */
export interface PageNote {
  /** Stable, machine-readable (`wrapped_fragment`). */
  readonly code: string;
  /** Plain words for the agent. */
  readonly message: string;
}

export interface PagePolicy {
  /**
   * Prepare `html` before it is validated. `requested` is the caller's own `normalize` flag. The default wraps a
   * fragment only when `requested` is true; a host that always wraps simply ignores it. Edits are never passed
   * through here: they are applied to the stored page, and the result is validated.
   */
  readonly normalize?: (input: {
    readonly html: string;
    readonly title?: string;
    readonly requested: boolean;
  }) => { readonly html: string; readonly notes: readonly PageNote[] };
  /**
   * Replaces the kit's validator. Receives the final page (after normalization, after edits) and the policy limits.
   * Throw a `DomainError` (code `invalid`) to refuse, or return the same report the kit's validator returns.
   * Anything else it throws, or a malformed report, refuses the page: a validator that fails never lets a page in.
   */
  readonly validate?: (html: string, limits: Limits) => PageReport;
}

/** What `publish` and `update` report beyond the metadata. Absent unless something was said. */
export interface PageOutcome {
  readonly notes: readonly PageNote[];
}

export const WRAPPED_FRAGMENT_NOTE: PageNote = {
  code: 'wrapped_fragment',
  message:
    'The page was an HTML fragment, so it was wrapped in a complete document (doctype, head and body). ' +
    'Send a complete document to keep full control of the head.',
};

/** The kit's own normalizer: wrap only when requested, and say so. */
export function defaultNormalize(input: { readonly html: string; readonly requested: boolean }): {
  html: string;
  notes: PageNote[];
} {
  if (input.requested !== true) return { html: input.html, notes: [] };
  const result = normalizeFragmentDetailed(input.html);
  return { html: result.html, notes: result.wrapped ? [WRAPPED_FRAGMENT_NOTE] : [] };
}

/** A hook that fails refuses the page, in words that do not leak what the host's code threw. */
const refused = (what: string): DomainError =>
  invalid(`The page could not be checked (${what}), so it was not accepted.`);

function cleanNotes(value: unknown): PageNote[] {
  if (!Array.isArray(value)) throw refused('the page policy returned malformed notes');
  return value.map((note) => {
    const n = note as Partial<PageNote> | null;
    if (!n || typeof n.code !== 'string' || typeof n.message !== 'string') throw refused('the page policy returned a malformed note');
    return { code: n.code, message: n.message };
  });
}

/** Run the host's (or the default) normalizer. Never throws anything but a `DomainError`. */
export function normalizePage(
  policy: PagePolicy | undefined,
  input: { readonly html: string; readonly title?: string; readonly requested: boolean },
): { html: string; notes: PageNote[] } {
  if (!policy?.normalize) return defaultNormalize(input);
  try {
    const out = policy.normalize({
      html: input.html,
      ...(input.title === undefined ? {} : { title: input.title }),
      requested: input.requested,
    }) as { html?: unknown; notes?: unknown } | null;
    if (!out || typeof out.html !== 'string') throw refused('the page policy returned no page');
    return { html: out.html, notes: cleanNotes(out.notes ?? []) };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw refused('the page policy failed to prepare it');
  }
}

/**
 * The validator the aggregate calls: the host's when one is installed, the kit's otherwise. A host
 * validator is trusted to be stricter or different, but not to be silent: its report must be well formed, and the page
 * still may not exceed `limits.maxBytes`, which is a storage contract and not a style choice.
 */
export function pageValidator(policy: PagePolicy | undefined): ((html: string, limits: Limits) => PageReport) | undefined {
  if (!policy?.validate) return undefined;
  const host = policy;
  return (html, limits) => {
    let report: unknown;
    try {
      report = host.validate?.(html, limits); // called on the policy, so a class-based policy keeps its `this`
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw refused('the page validator failed');
    }
    const r = report as Partial<PageReport> | null;
    if (!r || typeof r.bytes !== 'number' || !Number.isFinite(r.bytes) || r.bytes < 0 || !Array.isArray(r.warnings)) {
      throw refused('the page validator returned a malformed report');
    }
    // The size floor reuses the kit's own wording; everything else is the host's call. `bytes` is measured
    // here, not taken on trust, because it is what the stored version records.
    const bytes = Buffer.byteLength(html, 'utf8');
    if (bytes > limits.maxBytes) validatePage(html, limits);
    return { bytes, warnings: r.warnings.map(String) };
  };
}

/**
 * The result fields for a tool or REST answer: `notes` when there are any, and `note` (the message) when
 * there is exactly one, for hosts and agents that expect a single string. Empty when nothing was said, so an
 * answer without notes is byte for byte the answer it always was.
 */
export function noteFields(notes: readonly PageNote[] | undefined): { notes?: PageNote[]; note?: string } {
  if (!notes || notes.length === 0) return {};
  return { notes: notes.map((n) => ({ code: n.code, message: n.message })), ...(notes.length === 1 ? { note: notes[0]!.message } : {}) };
}
