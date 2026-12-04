/**
 * Reading a failure the capability server reported. Modules throw with `detail.cap = {code, ...hints}`
 * (see `application/capabilities/failure.ts`); the HTTP provider hands it through as `error.detail`.
 * A chrome provider uses this to relay the page-facing code and hints, falling back to the transport's
 * own code for failures that never reached a module (a 403 from the door, a network error).
 */

export interface CapFailureView {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly server?: string;
  readonly result?: unknown;
  readonly text?: string;
}

export function readFailure(error: unknown): CapFailureView & { readonly transport: string } {
  const e = error as { code?: unknown; message?: unknown; detail?: { cap?: Record<string, unknown> } } | null;
  const transport = typeof e?.code === 'string' ? e.code : 'unavailable';
  const message = typeof e?.message === 'string' ? e.message : 'The call failed';
  const cap = e?.detail?.cap;
  if (cap && typeof cap.code === 'string') {
    return {
      transport,
      code: cap.code,
      message,
      ...(cap.retryable === true ? { retryable: true } : {}),
      ...(typeof cap.retryAfterMs === 'number' ? { retryAfterMs: cap.retryAfterMs } : {}),
      ...(typeof cap.server === 'string' ? { server: cap.server } : {}),
      ...(cap.result === undefined ? {} : { result: cap.result }),
      ...(typeof cap.text === 'string' ? { text: cap.text } : {}),
    };
  }
  return { transport, code: transport, message };
}

/** An error the capability host relays to the page: `{code, message, detail}`. */
export function relayed(view: { readonly code: string; readonly message: string; readonly [hint: string]: unknown }): Error & { code: string; detail: Record<string, unknown> } {
  const { code, message, ...hints } = view;
  return Object.assign(new Error(message), { code, detail: hints as Record<string, unknown> });
}
