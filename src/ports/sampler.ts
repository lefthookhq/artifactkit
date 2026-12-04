/**
 * The model behind the `sample` capability (ADR 0007 §7). One verb: ask, stream the answer, optionally
 * run the page's tools between rounds.
 *
 * This is the one capability that cannot work without an external model, so a deployment that has no
 * `Sampler` simply does not serve `sample` and `claude.use("sample")` resolves null. The port knows
 * nothing about HTTP, keys or vendors; the Anthropic adapter is the reference and keeps its key in
 * its own closure, never in anything that crosses to a page.
 *
 * Tools execute in the PAGE (they close over page state), so the sampler cannot run them itself: it
 * calls `runTool`, and whoever composed the call decides how a result gets back (the capability module
 * relays through the chrome). A thrown error from `runTool` is reported to the model as the tool's
 * failure; it does not end the call.
 */

import type { ModelTier, SampleEffort, SampleMessage, SampleToolSpec } from '../domain/sample/sample.ts';

export interface SamplerCapabilities {
  /** Can it carry page tools across rounds? */
  readonly tools: boolean;
  /** Can it take images? A page's `images` declaration is only honoured when this is true. */
  readonly images: boolean;
  /** Most tool rounds before the last one is forced to answer. */
  readonly maxToolRounds: number;
}

export interface SamplerImage {
  readonly mediaType: string;
  /** Base64, no data: prefix. */
  readonly data: string;
}

export interface SamplerToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export interface SamplerToolResult {
  /** Text the model reads. Already bounded by the caller. */
  readonly content: string;
  readonly isError: boolean;
}

export interface SamplerOptions {
  readonly modelTier: ModelTier;
  /** A named model. Honoured only if the host allows it; otherwise the call runs on `modelTier` silently. */
  readonly model?: string;
  readonly effort?: SampleEffort;
  readonly tools?: readonly SampleToolSpec[];
  /** Shown to the model with the final user turn. */
  readonly images?: readonly SamplerImage[];
  /** The page will machine-parse the reply (`sample.json`): the model is told so. */
  readonly json?: boolean;
  readonly signal?: AbortSignal;
  /** Called with each piece as it is written. `text` is everything so far. Never after the call settles. */
  readonly onText?: (update: { readonly text: string; readonly delta: string }) => void;
  readonly runTool?: (call: SamplerToolCall, signal: AbortSignal) => Promise<SamplerToolResult>;
}

export interface SamplerResult {
  /** Every round's text, a blank line between rounds. Never blank (that is `empty_completion`). */
  readonly text: string;
  /** The answer stopped at a length limit. */
  readonly truncated: boolean;
  /** The tier that answered. */
  readonly modelTierApplied: ModelTier;
  /** The model the page named, when it answered. */
  readonly modelApplied?: string;
}

export interface Sampler {
  readonly capabilities: SamplerCapabilities;
  /** Rejects with a `SampleFailure` (domain/sample) for every failure, never a bare Error. */
  complete(messages: readonly SampleMessage[], options: SamplerOptions): Promise<SamplerResult>;
}
