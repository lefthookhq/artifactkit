/**
 * `sample`: what a page may ask a model, and what it hears back (ADR 0007 §7).
 *
 * The rules here are the ones that must hold whoever runs the model: the shape of an input, the size
 * ceilings, which tool specs are acceptable, the closed set of error codes. They run twice on purpose,
 * once in the page (so a malformed call never costs a round trip) and once on the server (because the
 * page is not the party that has to be right). Pure: no clock, no I/O.
 */

import { invalid } from '../errors.ts';

/** Claude's page contract: at most this many UTF-8 bytes of text across the whole input. */
export const MAX_PROMPT_BYTES = 262_144;
export const MAX_TOOLS = 16;
export const MAX_TOOL_DESCRIPTION_BYTES = 1024;
export const MAX_TOOL_SCHEMA_BYTES = 4096;
/** A tool's result, JSON-encoded, before it goes back to the model. */
export const MAX_TOOL_RESULT_BYTES = 32 * 1024;
/** `context.signal` aborts after this long, so a hung page function cannot hold a call forever. */
export const TOOL_TIMEOUT_MS = 150_000;
export const MODEL_TIERS = ['default', 'complex', 'quick'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export const EFFORTS = ['low', 'medium', 'high'] as const;
export type SampleEffort = (typeof EFFORTS)[number];

export const IMAGE_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
export const IMAGE_LIMITS = { maxCount: 4, maxInputBytes: 20 * 1024 * 1024 } as const;

/** The closed set a page branches on. Anything else a page sees is `upstream_error`. */
export const SAMPLE_ERROR_CODES = [
  'invalid_request', 'prompt_too_large', 'images_unavailable', 'tools_unavailable', 'image_rejected', 'cancelled',
  'not_granted', 'session_expired', 'sampling_disabled', 'not_declared', 'rate_limited', 'refused', 'empty_completion',
  'invalid_json', 'upstream_error', 'capability_disabled', 'capability_removed', 'transform_error', 'queue_overflow',
] as const;
export type SampleErrorCode = (typeof SAMPLE_ERROR_CODES)[number];

export class SampleFailure extends Error {
  readonly code: SampleErrorCode;
  /** The part of the answer the page may keep on screen. */
  readonly text: string | undefined;
  constructor(code: SampleErrorCode, message: string, text?: string) {
    super(message);
    this.name = 'SampleFailure';
    this.code = code;
    this.text = text;
  }
}

export const isSampleErrorCode = (value: unknown): value is SampleErrorCode =>
  typeof value === 'string' && (SAMPLE_ERROR_CODES as readonly string[]).includes(value);

const bytes = (text: string): number => new TextEncoder().encode(text).length;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface SampleMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

/**
 * A string prompt, or turns that start and end on `user`. Consecutive same-role turns are fine and are
 * read as one, so the list is returned as given. Throws `SampleFailure` with the contract's codes.
 */
export function validateInput(input: unknown): SampleMessage[] {
  if (typeof input === 'string') {
    if (input.trim() === '') throw new SampleFailure('invalid_request', 'input is empty; pass a prompt string or a list of turns');
    if (bytes(input) > MAX_PROMPT_BYTES) throw new SampleFailure('prompt_too_large', `input is over ${MAX_PROMPT_BYTES} bytes; send an excerpt`);
    return [{ role: 'user', content: input }];
  }
  if (!Array.isArray(input) || input.length === 0) {
    throw new SampleFailure('invalid_request', 'input is a prompt string, or a non-empty list of { role, content } turns (the prompt goes first, not in an object)');
  }
  let total = 0;
  const out: SampleMessage[] = [];
  for (const [i, turn] of input.entries()) {
    if (!isObject(turn) || (turn.role !== 'user' && turn.role !== 'assistant')) throw new SampleFailure('invalid_request', `turn ${i} needs role "user" or "assistant"`);
    if (typeof turn.content !== 'string' || turn.content.trim() === '') throw new SampleFailure('invalid_request', `turn ${i} needs non-empty string content (images go in options.images)`);
    total += bytes(turn.content);
    out.push({ role: turn.role, content: turn.content });
  }
  if ((out[0] as SampleMessage).role !== 'user' || (out[out.length - 1] as SampleMessage).role !== 'user') {
    throw new SampleFailure('invalid_request', 'the turns must start and end with a "user" turn');
  }
  if (total > MAX_PROMPT_BYTES) throw new SampleFailure('prompt_too_large', `the turns total over ${MAX_PROMPT_BYTES} bytes; drop the oldest turns`);
  return out;
}

export interface SampleToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: { readonly type: 'object'; readonly [k: string]: unknown };
}

const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;

/** What crosses to the model: name, description and schema, never code. `execute` stays in the page. */
export function validateToolSpecs(tools: unknown): SampleToolSpec[] {
  if (!Array.isArray(tools)) throw new SampleFailure('invalid_request', 'tools is an array of { name, description, inputSchema?, execute }');
  if (tools.length > MAX_TOOLS) throw new SampleFailure('invalid_request', `at most ${MAX_TOOLS} tools per call`);
  const seen = new Set<string>();
  return tools.map((t, i) => {
    if (!isObject(t)) throw new SampleFailure('invalid_request', `tools[${i}] is not an object`);
    if (typeof t.name !== 'string' || !TOOL_NAME.test(t.name)) throw new SampleFailure('invalid_request', `tools[${i}].name is 1-128 of A-Z a-z 0-9 _ -`);
    if (seen.has(t.name)) throw new SampleFailure('invalid_request', `tools[${i}].name "${t.name}" is a duplicate`);
    seen.add(t.name);
    if (typeof t.description !== 'string' || t.description.trim() === '') throw new SampleFailure('invalid_request', `tools[${i}] needs a description; it is all the model knows about the tool`);
    if (bytes(t.description) > MAX_TOOL_DESCRIPTION_BYTES) throw new SampleFailure('invalid_request', `tools[${i}].description is over ${MAX_TOOL_DESCRIPTION_BYTES} bytes`);
    let inputSchema: SampleToolSpec['inputSchema'];
    if (t.inputSchema !== undefined) {
      if (!isObject(t.inputSchema) || t.inputSchema.type !== 'object') throw new SampleFailure('invalid_request', `tools[${i}].inputSchema is a JSON Schema with type "object"`);
      if (bytes(JSON.stringify(t.inputSchema)) > MAX_TOOL_SCHEMA_BYTES) throw new SampleFailure('invalid_request', `tools[${i}].inputSchema is over ${MAX_TOOL_SCHEMA_BYTES} bytes`);
      inputSchema = t.inputSchema as SampleToolSpec['inputSchema'];
    }
    return { name: t.name, description: t.description, ...(inputSchema ? { inputSchema } : {}) };
  });
}

export interface SampleCachePolicy {
  /** `false`: ask every time, store nothing. */
  readonly enabled: boolean;
  readonly gcTimeMs: number;
  readonly refresh: boolean;
}

export const DEFAULT_GC_MS = 300_000;
export const MAX_GC_MS = 86_400_000;

/** Omitted or `true`: five minutes. `{gcTime, refresh}` tunes it. `gcTime: 0` is a bug, not "off". */
export function validateCache(cache: unknown): SampleCachePolicy {
  if (cache === undefined || cache === true) return { enabled: true, gcTimeMs: DEFAULT_GC_MS, refresh: false };
  if (cache === false) return { enabled: false, gcTimeMs: 0, refresh: false };
  if (!isObject(cache)) throw new SampleFailure('invalid_request', 'cache is true, false or { gcTime?, refresh? }');
  const { gcTime, refresh } = cache;
  if (gcTime !== undefined && (typeof gcTime !== 'number' || !Number.isFinite(gcTime) || gcTime <= 0)) {
    throw new SampleFailure('invalid_request', 'cache.gcTime is a number of ms greater than zero (pass cache: false to turn caching off)');
  }
  if (refresh !== undefined && typeof refresh !== 'boolean') throw new SampleFailure('invalid_request', 'cache.refresh is true or false');
  return { enabled: true, gcTimeMs: Math.min(typeof gcTime === 'number' ? gcTime : DEFAULT_GC_MS, MAX_GC_MS), refresh: refresh === true };
}

/** The `sample.json` reading: the whole reply, else one code fence, else first `{`/`[` to last `}`/`]`. */
export function parseSampleJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const attempt = (candidate: string): { ok: true; value: unknown } | undefined => {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      return undefined;
    }
  };
  const whole = attempt(text.trim());
  if (whole) return whole;
  const fence = /```(?:json|JSON)?\s*\n([\s\S]*?)\n?```/.exec(text);
  if (fence?.[1] !== undefined) {
    const inFence = attempt(fence[1].trim());
    if (inFence) return inFence;
  }
  const open = text.search(/[{[]/);
  const close = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (open !== -1 && close > open) {
    const span = attempt(text.slice(open, close + 1));
    if (span) return span;
  }
  return { ok: false };
}

/* ── the declaration ──────────────────────────────────────────────────── */

/** `capabilities: { sample: {} }`, or `{ sample: { images: true } }` to pass images. */
export function validateSampleConfig(config: unknown): Record<string, unknown> {
  if (!isObject(config)) throw invalid('capabilities.sample is an object (use {} for the defaults)');
  for (const key of Object.keys(config)) {
    if (key !== 'images') throw invalid(`capabilities.sample has an unknown option "${key}". Options: images.`);
  }
  if (config.images !== undefined && typeof config.images !== 'boolean') throw invalid('capabilities.sample.images is true or false');
  return config.images === undefined ? {} : { images: config.images };
}
