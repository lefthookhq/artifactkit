/**
 * The email gate in front of a share link (ADR 0004).
 *
 * Two things live here and nothing else: the reader's pass (a signed, stateless cookie that names one
 * artifact) and the capture itself (validate → store → emit → mint). The page is presentation and
 * lives in `http/gate-page.ts`; the cookie is an HTTP header and lives in the handler. No storage
 * technology and no framework is knowable from this file.
 */

import type { ArtifactId } from '../domain/artifact/artifact.ts';
import type { AnalyticsSink, LeadStore } from '../ports/index.ts';
import type { Deps } from './artifacts.ts';

/** `__Host-` forces Secure, Path=/ and no Domain: a sibling subdomain cannot set or shadow it. */
export const GATE_COOKIE = '__Host-akg';

/** Thirty days. Long enough not to re-ask a reader, short enough that a scraped cookie is not forever. */
export const PASS_TTL_SECONDS = 30 * 24 * 60 * 60;

/** RFC 5321's ceiling for the whole address; 64 for the local part. */
export const MAX_EMAIL_CHARS = 254;
const MAX_LOCAL_CHARS = 64;

export const LEAD_EVENT = 'artifact.lead.captured';

/** What a share token points at, as far as the gate needs to know. No bodies are read. */
export interface GateTarget {
  readonly artifactId: ArtifactId;
  readonly title: string;
  readonly version: number;
}

/**
 * Resolve a share token the way `serveArtifact` does — the token must still be the artifact's current
 * share token, not merely a key that once existed — but without loading a single body. A revoked link
 * is a miss here exactly as it is a miss there.
 */
export async function resolveGateTarget(deps: Deps, shareToken: string): Promise<GateTarget | null> {
  const id = await deps.store.resolveShare(shareToken);
  if (!id) return null;
  const meta = await deps.store.get(id);
  if (!meta || meta.shareToken !== shareToken) return null;
  return { artifactId: id, title: meta.title, version: meta.version };
}

export type EmailVerdict =
  | { readonly ok: true; readonly email: string }
  | { readonly ok: false; readonly message: string };

/**
 * What the gate accepts. Not an RFC 5322 parser: a string a person typed, refused only when it cannot
 * be a deliverable address. Newlines go first and by name — a control character in a form field is the
 * start of header injection in whatever mailer the operator wires up later.
 */
export function inspectEmail(raw: unknown): EmailVerdict {
  if (typeof raw !== 'string') return { ok: false, message: 'Enter an email address.' };
  const email = raw.trim();
  if (email === '') return { ok: false, message: 'Enter an email address.' };
  if (/[\r\n\u0000-\u001f\u007f]/.test(raw)) return { ok: false, message: 'That address contains a line break.' };
  if (/\s/.test(email)) return { ok: false, message: 'An email address cannot contain spaces.' };
  if (email.length > MAX_EMAIL_CHARS) return { ok: false, message: 'That address is too long.' };
  const parts = email.split('@');
  if (parts.length !== 2) return { ok: false, message: 'An email address needs exactly one @.' };
  const [local, domain] = parts as [string, string];
  if (local === '' || local.length > MAX_LOCAL_CHARS) return { ok: false, message: 'The part before @ is not valid.' };
  if (!/^[A-Za-z0-9._%+'-]+$/.test(local)) return { ok: false, message: 'The part before @ has an unusual character.' };
  if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(domain)) {
    return { ok: false, message: 'The domain after @ needs a dot, like example.com.' };
  }
  if (domain.split('.').some((label) => label === '' || label.startsWith('-') || label.endsWith('-'))) {
    return { ok: false, message: 'The domain after @ is not valid.' };
  }
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  if (tld.length < 2) return { ok: false, message: 'The domain after @ needs a real TLD.' };
  return { ok: true, email };
}

/* ── the pass ───────────────────────────────────────────────────────────── */

export interface PassClaims {
  readonly id: string;
  readonly exp: number;
}

/** Same shape as `viewTokenPayload`, same signer, one version prefix. */
export const passPayload = (claims: PassClaims): string => `g1.${claims.id}.${claims.exp}`;

export async function mintPass(deps: Deps, claims: PassClaims): Promise<string> {
  return deps.runtime.signer.sign(passPayload(claims));
}

/** Null for absent, malformed, tampered or expired — the caller sees one state, not four. */
export async function readPass(deps: Deps, token: string | null): Promise<PassClaims | null> {
  if (!token) return null;
  const cut = token.lastIndexOf('.');
  if (cut <= 0) return null;
  const payload = token.slice(0, cut);
  const signature = token.slice(cut + 1);
  if (!payload || !signature) return null;
  if (!(await deps.runtime.signer.verify(payload, signature))) return null;
  const [version, id, exp] = payload.split('.');
  if (version !== 'g1' || !id || !exp || !/^\d{1,12}$/.test(exp)) return null;
  return { id, exp: Number(exp) };
}

/* ── capture ────────────────────────────────────────────────────────────── */

export interface CaptureInput {
  readonly leads: LeadStore;
  readonly analytics?: AnalyticsSink;
  readonly artifactId: ArtifactId;
  readonly version: number;
  readonly email: string;
  readonly now: Date;
}

export interface CaptureResult {
  /** False when this address was already on the artifact's list; no event is emitted in that case. */
  readonly stored: boolean;
}

/**
 * Store the lead, then emit. The order is the contract: a reader only gets a pass after the address
 * is kept, so a store failure cannot hand out the artifact for an address that was lost.
 *
 * The event carries the address as `distinct_id` because that is the lead list — and it goes to the
 * analytics sink only, never to the durable event log, which is readable over HTTP (ADR 0004).
 */
export async function captureLead(input: CaptureInput): Promise<CaptureResult> {
  const stored = await input.leads.record({
    artifactId: input.artifactId,
    email: input.email,
    version: input.version,
    capturedAt: input.now.toISOString(),
  });

  if (stored && input.analytics) {
    try {
      await input.analytics.capture({
        name: LEAD_EVENT,
        distinctId: input.email,
        properties: { artifact_id: input.artifactId, version: input.version },
      });
    } catch {
      // Analytics is a copy of the list, not the transaction. A reader who opted in keeps their pass.
    }
  }

  return { stored };
}
